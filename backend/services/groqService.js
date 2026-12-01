// backend/services/groqService.js - STRUCTURED JSON GROQ INTEGRATION WITH FACT VALIDATION

const path = require('path');
const Groq = require('groq-sdk');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

let groq = null;

const DEFAULT_PRIMARY_MODEL = 'openai/gpt-oss-120b';
const DEFAULT_FALLBACK_MODELS = ['openai/gpt-oss-20b', 'qwen/qwen3.8-27b'];
const REQUEST_TIMEOUT_MS = 15000;

const getConfiguredModels = () => {
  const primary = (process.env.GROQ_PRIMARY_MODEL || DEFAULT_PRIMARY_MODEL).trim();
  const fallbacksRaw = process.env.GROQ_FALLBACK_MODELS;
  const fallbacks = fallbacksRaw
    ? fallbacksRaw.split(',').map(m => m.trim()).filter(Boolean)
    : DEFAULT_FALLBACK_MODELS;

  return [...new Set([primary, ...fallbacks].filter(Boolean))];
};

const initGroq = () => {
  if (!groq && process.env.GROQ_API_KEY && process.env.GROQ_API_KEY !== 'your_groq_api_key_here') {
    try {
      groq = new Groq({
        apiKey: process.env.GROQ_API_KEY,
        timeout: REQUEST_TIMEOUT_MS
      });
      const models = getConfiguredModels();
      console.log('✅ Groq API initialized successfully');
      console.log('📡 Primary model:', models[0]);
      console.log('📡 Fallback models:', models.slice(1).join(', ') || 'None');
    } catch (error) {
      console.error('❌ Groq init failed:', error.message);
    }
  }
  return groq;
};

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const callWithRetry = async (fn, retries = 2, initialDelay = 1000) => {
  let lastError;

  for (let i = 0; i < retries; i++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const isRateLimit = error.status === 429 || error.message?.includes('rate_limit');

      if (isRateLimit && i < retries - 1) {
        const waitTime = initialDelay * Math.pow(2, i);
        console.log(`⚠️ Rate limit. Retry in ${waitTime / 1000}s...`);
        await delay(waitTime);
        continue;
      }
      throw error;
    }
  }
  throw lastError;
};

const formatProductLabel = (productInfo = {}) => {
  const parts = [productInfo.brand, productInfo.name]
    .map(v => (typeof v === 'string' ? v.trim() : ''))
    .filter(v => v && !/^unknown (product|brand)$/i.test(v));
  return [...new Set(parts)].join(' - ');
};

const buildStructuredFacts = (ingredientsText, analysisResult, productInfo = {}) => {
  const nutrition = productInfo.nutrition || null;
  const formatNutrient = (val, unit) =>
    typeof val === 'number' && Number.isFinite(val) ? `${val} ${unit}` : 'not available';

  const verifiedNutrition = nutrition
    ? {
        basis: nutrition.basisLabel || nutrition.basis || 'unknown',
        calories: formatNutrient(nutrition.calories, 'kcal'),
        sugar: formatNutrient(nutrition.sugar, 'g'),
        sodium: nutrition.sodium !== null && nutrition.sodium !== undefined
          ? `${nutrition.sodium} mg${nutrition.sodiumDerived ? ' (derived from salt)' : ''}`
          : 'not available',
        totalFat: formatNutrient(nutrition.fat, 'g'),
        saturatedFat: formatNutrient(nutrition.saturatedFat, 'g'),
        protein: formatNutrient(nutrition.protein, 'g'),
        fiber: formatNutrient(nutrition.fiber, 'g')
      }
    : null;

  return {
    product: formatProductLabel(productInfo) || 'Scanned food product',
    categories: productInfo.categories || null,
    dataSource: productInfo.dataSource || 'ingredients_text',
    deterministicScore: `${analysisResult.score}/10`,
    rating: analysisResult.rating || null,
    verifiedNutrition,
    flaggedIngredients: analysisResult.harmfulIngredients || [],
    beneficialIngredients: analysisResult.goodIngredients || [],
    personalWarnings: (analysisResult.warnings || [])
      .map(w => (typeof w === 'string' ? w : `${w.condition}: ${w.warning}`))
      .filter(Boolean),
    ingredientsText: (ingredientsText || '').substring(0, 800)
  };
};

const extractJsonObject = (rawContent) => {
  if (!rawContent || typeof rawContent !== 'string') return null;
  const stripped = rawContent
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(stripped);
  } catch (e) {
    const start = stripped.indexOf('{');
    const end = stripped.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(stripped.slice(start, end + 1));
      } catch (err) {
        return null;
      }
    }
    return null;
  }
};

const parseAndValidateAiResponse = (rawContent, ingredientsText, analysisResult, productInfo = {}) => {
  const parsed = extractJsonObject(rawContent);
  if (!parsed || typeof parsed !== 'object') {
    return { valid: false, reason: 'Response was not valid JSON' };
  }

  const cleanText = (s) => (typeof s === 'string' ? s.replace(/\*\*/g, '').trim() : '');
  const summary = cleanText(parsed.summary);
  if (!summary || summary.length < 20) {
    return { valid: false, reason: 'Missing or too short summary' };
  }

  const ingredientsLower = (ingredientsText || '').toLowerCase();
  const harmfulList = (analysisResult.harmfulIngredients || []).map(x => String(x).toLowerCase());
  const hasPalmOil =
    /\b(palm oil|palmolein)\b/i.test(ingredientsLower) ||
    harmfulList.some(h => h.includes('palm'));

  const nutrition = productInfo.nutrition || null;
  const isVerifiedLowSugar = nutrition && typeof nutrition.sugar === 'number' && nutrition.sugar <= 5;
  const isVerifiedLowSodium = nutrition && typeof nutrition.sodium === 'number' && nutrition.sodium <= 100;

  const contradictsFacts = (text) => {
    const t = text.toLowerCase();
    if (!hasPalmOil && /\b(palm oil|palmolein)\b/.test(t)) return 'mentions unverified palm oil';
    if (isVerifiedLowSugar && /\b(high sugar|high in sugar|lot of sugar|loaded with sugar|excessive sugar)\b/.test(t)) {
      return 'claims high sugar despite low verified sugar';
    }
    if (isVerifiedLowSodium && /\b(high sodium|high in sodium|lot of sodium|excessive sodium)\b/.test(t)) {
      return 'claims high sodium despite low verified sodium';
    }
    return null;
  };

  const summaryContradiction = contradictsFacts(summary);
  if (summaryContradiction) {
    return { valid: false, reason: `Fact contradiction in summary: ${summaryContradiction}` };
  }

  const harmfulDetails = Array.isArray(parsed.harmfulDetails)
    ? parsed.harmfulDetails
        .map(cleanText)
        .filter(d => d.length > 10 && !contradictsFacts(d))
        .slice(0, 3)
    : [];

  const goodDetails = Array.isArray(parsed.goodDetails)
    ? parsed.goodDetails
        .map(cleanText)
        .filter(d => d.length > 10 && !contradictsFacts(d))
        .slice(0, 3)
    : [];

  const alternatives = [];
  if (Array.isArray(parsed.alternatives)) {
    for (const item of parsed.alternatives) {
      if (!item || typeof item !== 'object') continue;
      const name = cleanText(item.name);
      const description = cleanText(item.reason || item.description || 'General category suggestion; check nutrition label before choosing.');
      if (name && name.length >= 3) {
        alternatives.push({
          name,
          description,
          link: `https://www.amazon.in/s?k=${encodeURIComponent(name)}`
        });
      }
      if (alternatives.length >= 2) break;
    }
  }

  return {
    valid: true,
    data: {
      summary,
      harmfulDetails: harmfulDetails.length > 0 ? harmfulDetails : getHarmfulDetails(analysisResult.harmfulIngredients || [], nutrition),
      goodDetails: goodDetails.length > 0 ? goodDetails : getGoodDetails(analysisResult.goodIngredients || [], nutrition),
      alternatives
    }
  };
};

const getGroqExplanation = async (ingredientsText, analysisResult, productInfo = {}, options = {}) => {
  try {
    console.log('\n📡 ===== GROQ API CALL STARTED =====');

    const groqClient = options.groqClient || initGroq();

    if (!groqClient) {
      console.log('⚠️ Groq client not initialized, using fallback');
      return {
        ...getFallbackExplanation(ingredientsText, analysisResult, productInfo),
        modelUsed: 'deterministic_fallback'
      };
    }

    const facts = buildStructuredFacts(ingredientsText, analysisResult, productInfo);
    const activeModels = options.models || getConfiguredModels();

    const systemPrompt = [
      'You are an objective, approachable registered nutritionist explaining an already-computed food scan.',
      'Write in natural, fluent, professional everyday English—warm and clear, never robotic or preachy.',
      'Avoid cliché openers like "Let me be honest", "Here is the truth", or "Good news!". Never mention "doctor".',
      'STRICT FACTUALITY RULES:',
      '1. Use ONLY the provided JSON facts. Never invent nutrient quantities, ingredients, scores, or health claims.',
      '2. Do NOT mention palm oil, trans fat, sugar, or sodium unless present in the provided facts.',
      '3. If verified sugar is <= 5 g, do NOT describe the product as high in sugar.',
      '4. Never recalculate or state a different score than the provided deterministicScore.',
      '5. For alternatives: suggest up to 2 real products from the EXACT SAME food category (or [] if already healthy / no reliable match). Phrase reasons as general label-checking suggestions without inventing unverified percentage reductions.',
      '6. Return strictly a single JSON object with keys: "summary" (string), "harmfulDetails" (string[]), "goodDetails" (string[]), "alternatives" (array of {"name", "reason"}).'
    ].join('\n');

    const userPrompt = `Explain these verified food scan facts as JSON:\n${JSON.stringify(facts, null, 2)}`;

    for (let i = 0; i < activeModels.length; i++) {
      const model = activeModels[i];
      console.log(`📡 Trying model: ${model}...`);

      try {
        const completion = await callWithRetry(async () => {
          return await groqClient.chat.completions.create({
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt }
            ],
            model,
            response_format: { type: 'json_object' },
            temperature: 0.4,
            max_tokens: 1500
          });
        }, 2, 1000);

        const rawContent = completion?.choices?.[0]?.message?.content;
        const validated = parseAndValidateAiResponse(rawContent, ingredientsText, analysisResult, productInfo);

        if (validated.valid) {
          console.log(`✅ Success with model: ${model}`);
          return {
            ...validated.data,
            modelUsed: model
          };
        }

        console.log(`⚠️ Model ${model} returned invalid/inconsistent output (${validated.reason}), trying next model...`);
      } catch (error) {
        console.log(`⚠️ Model ${model} failed:`, error.message);
      }
    }

    console.log('⚠️ All Groq models unavailable or failed validation, using deterministic fallback');
    return {
      ...getFallbackExplanation(ingredientsText, analysisResult, productInfo),
      modelUsed: 'deterministic_fallback'
    };
  } catch (error) {
    console.error('❌ Groq Error:', error.message);
    return {
      ...getFallbackExplanation(ingredientsText, analysisResult, productInfo),
      modelUsed: 'deterministic_fallback'
    };
  }
};

// ============================================================
// DETERMINISTIC CATEGORY ALTERNATIVES & EXPLANATION FALLBACK
// ============================================================

function getAlternativeFromProductType(ingredientsText, harmfulIngredients, score) {
  const text = (ingredientsText || '').toLowerCase();
  const alternatives = [];

  if (score >= 7.5) {
    return alternatives;
  }

  // CARBONATED SOFT DRINKS / COLA / SODA
  if (/\b(coca-cola|coke|pepsi|cola|soda|carbonated water|soft drink|sprite|fanta|thums up)\b/.test(text)) {
    alternatives.push({
      name: 'Unsweetened Sparkling Water',
      description: 'General beverage suggestion; check labels for zero added sugar and zero sweeteners',
      link: 'https://www.amazon.in/s?k=Unsweetened+Sparkling+Water'
    });
    alternatives.push({
      name: 'Plain Tender Coconut Water',
      description: 'General beverage suggestion; check labels to confirm no added sugar',
      link: 'https://www.amazon.in/s?k=Tender+Coconut+Water+No+Added+Sugar'
    });
    return alternatives;
  }

  // BISCUIT / COOKIE
  if (/\b(biscuit|cookie|oreo|parle|marie|digestive|glucose|good day|nutrichoice)\b/.test(text)) {
    alternatives.push({
      name: 'Whole Wheat Digestive Biscuits',
      description: 'General biscuit-category suggestion; check labels for whole-grain flour, lower sugar, and no palm oil',
      link: 'https://www.amazon.in/s?k=Whole+Wheat+Digestive+Biscuits'
    });
    alternatives.push({
      name: 'Oats & Multigrain Biscuits',
      description: 'General biscuit-category suggestion; compare fiber and added sugar per 100g on the pack',
      link: 'https://www.amazon.in/s?k=Oats+Multigrain+Biscuits'
    });
    return alternatives;
  }

  // CHIPS / NAMKEEN / BHUJIA
  if (/\b(chip|crisp|lays|lay's|bhujia|namkeen|besan|moth dal|potato flakes)\b/.test(text)) {
    alternatives.push({
      name: 'Baked Whole-Grain Chips',
      description: 'General snack-category suggestion; compare total fat, saturated fat, and sodium per 100g',
      link: 'https://www.amazon.in/s?k=Baked+Multigrain+Chips'
    });
    alternatives.push({
      name: 'Unsalted Roasted Chickpeas (Chana)',
      description: 'General savoury snack suggestion; check labels for low added salt and minimal oil',
      link: 'https://www.amazon.in/s?k=Roasted+Chana+Unsalted'
    });
    return alternatives;
  }

  // CHOCOLATE
  if (/\b(chocolate|cocoa|cacao)\b/.test(text)) {
    alternatives.push({
      name: '70%+ Dark Chocolate',
      description: 'General chocolate suggestion; check the nutrition panel for lower added sugar per 100g',
      link: 'https://www.amazon.in/s?k=70+Dark+Chocolate'
    });
    return alternatives;
  }

  // BREAD
  if (/\b(bread|bun|pav|toast)\b/.test(text)) {
    alternatives.push({
      name: '100% Whole Wheat Bread',
      description: 'General bread suggestion; verify whole wheat flour is the first ingredient and check sodium',
      link: 'https://www.amazon.in/s?k=100+Whole+Wheat+Bread'
    });
    return alternatives;
  }

  // NOODLES / PASTA
  if (/\b(noodle|noodles|maggi|pasta)\b/.test(text)) {
    alternatives.push({
      name: 'Whole-Wheat Atta Noodles',
      description: 'General noodle suggestion; compare sodium and saturated fat per 100g on the label',
      link: 'https://www.amazon.in/s?k=Whole+Wheat+Atta+Noodles'
    });
    alternatives.push({
      name: 'Millet or Oats Noodles',
      description: 'General noodle suggestion; check labels for non-palm oils and moderate seasoning sodium',
      link: 'https://www.amazon.in/s?k=Millet+Noodles'
    });
    return alternatives;
  }

  // BREAKFAST CEREAL / CORN FLAKES / OATS
  if (/\b(corn flakes|cornflakes|corn grits|cereal|oat|oats|muesli)\b/.test(text)) {
    alternatives.push({
      name: 'Plain Rolled Oats',
      description: 'General breakfast-cereal suggestion; single whole-grain ingredient with no added sugar or salt',
      link: 'https://www.amazon.in/s?k=Plain+Rolled+Oats'
    });
    alternatives.push({
      name: 'No-Added-Sugar Muesli',
      description: 'General breakfast-cereal suggestion; check the label for whole grains and low added sugars',
      link: 'https://www.amazon.in/s?k=No+Added+Sugar+Muesli'
    });
    return alternatives;
  }

  // JUICE
  if (/\b(juice)\b/.test(text)) {
    alternatives.push({
      name: '100% Cold-Pressed Juice (No Added Sugar)',
      description: 'General juice suggestion; check ingredients to confirm 100% fruit with no added sugar',
      link: 'https://www.amazon.in/s?k=100+Percent+Fruit+Juice+No+Added+Sugar'
    });
    return alternatives;
  }

  // No fabricated snack alternative when product category cannot be reliably identified
  return alternatives;
}

function getHarmfulDetails(harmfulIngredients, nutrition = null) {
  const details = [];
  if (harmfulIngredients && harmfulIngredients.some(h => h.includes('sugar'))) {
    const sugarNote = nutrition && typeof nutrition.sugar === 'number'
      ? `At ${nutrition.sugar}g sugar (${nutrition.basisLabel || 'per 100g'}), frequent intake can cause quick blood glucose rises and excess calories.`
      : 'Added sugars digest quickly, which can trigger blood sugar spikes and extra calories with little nutritional value.';
    details.push(sugarNote);
  }
  if (harmfulIngredients && harmfulIngredients.some(h => h.includes('sodium'))) {
    const sodiumNote = nutrition && typeof nutrition.sodium === 'number'
      ? `Sodium is ${nutrition.sodium}mg (${nutrition.basisLabel || 'per 100g'}), which contributes significantly toward daily salt intake and blood pressure load.`
      : 'Elevated sodium levels can promote water retention and put extra strain on blood pressure over time.';
    details.push(sodiumNote);
  }
  if (harmfulIngredients && harmfulIngredients.some(h => h.includes('palm'))) {
    details.push('Palm oil / palmolein is relatively high in saturated fat, which can raise LDL (bad) cholesterol if eaten often.');
  }
  if (harmfulIngredients && harmfulIngredients.some(h => h.includes('saturated fat'))) {
    details.push('Elevated saturated fat levels can contribute to higher LDL cholesterol when consumed frequently.');
  }
  if (harmfulIngredients && harmfulIngredients.includes('artificial colors')) {
    details.push('Synthetic food dyes add visual appeal without offering nutritional benefit.');
  }
  if (details.length === 0 && harmfulIngredients && harmfulIngredients.length > 0) {
    details.push(`Flagged factors (${harmfulIngredients.join(', ')}) are best kept to moderate portions in a balanced diet.`);
  }
  return details;
}

function getGoodDetails(goodIngredients, nutrition = null) {
  const details = [];
  if (goodIngredients && goodIngredients.some(g => g.includes('fiber'))) {
    details.push('Dietary fiber supports healthy digestion, promotes fullness, and helps steady blood sugar.');
  }
  if (goodIngredients && goodIngredients.some(g => g.includes('protein'))) {
    details.push('Protein supports muscle maintenance and increases satiety between meals.');
  }
  if (goodIngredients && goodIngredients.includes('whole grains')) {
    details.push('Whole grains provide slower-releasing energy along with natural micronutrients and fiber.');
  }
  if (goodIngredients && goodIngredients.includes('natural ingredients')) {
    details.push('Minimal artificial additives make this a cleaner, less heavily processed choice.');
  }
  if (details.length === 0 && goodIngredients && goodIngredients.length > 0) {
    details.push(`Beneficial elements (${goodIngredients.join(', ')}) contribute helpful nutritional value.`);
  }
  return details;
}

function getFallbackSummary(analysisResult, productInfo = {}) {
  const score = analysisResult.score;
  const harmful = analysisResult.harmfulIngredients || [];
  const label = formatProductLabel(productInfo) || 'This product';

  if (score >= 7) {
    return `${label} earns a solid ${score}/10 based on the available ingredient and nutrition data, making it a reasonable option for regular consumption.`;
  } else if (score >= 4) {
    const concern = harmful.length > 0
      ? `mainly due to ${harmful.join(', ')}`
      : 'with limited overall nutritional density';
    return `${label} scores ${score}/10 (${concern}). It fits best as an occasional choice alongside less processed whole foods.`;
  } else {
    const concern = harmful.length > 0
      ? `driven primarily by ${harmful.join(', ')}`
      : 'due to heavily processed ingredients';
    return `${label} scores ${score}/10, ${concern}. Enjoying it occasionally and pairing with whole foods is a practical approach.`;
  }
}

const getFallbackExplanation = (ingredientsText, analysisResult, productInfo = {}) => {
  const productLabel = formatProductLabel(productInfo);
  const altContext = productLabel ? `${productLabel} ${ingredientsText || ''}` : (ingredientsText || '');
  const alternatives = getAlternativeFromProductType(altContext, analysisResult.harmfulIngredients || [], analysisResult.score);
  const nutrition = productInfo.nutrition || null;

  return {
    summary: getFallbackSummary(analysisResult, productInfo),
    harmfulDetails: getHarmfulDetails(analysisResult.harmfulIngredients || [], nutrition),
    goodDetails: getGoodDetails(analysisResult.goodIngredients || [], nutrition),
    alternatives
  };
};

module.exports = {
  getGroqExplanation,
  getFallbackExplanation,
  parseAndValidateAiResponse,
  buildStructuredFacts,
  getConfiguredModels,
  getAlternativeFromProductType
};