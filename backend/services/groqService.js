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

  const nutrientFields = ['calories', 'sugar', 'sodium', 'fat', 'saturatedFat', 'protein', 'fiber', 'carbohydrates'];
  const missingNutritionalFields = nutrition
    ? nutrientFields.filter(k => typeof nutrition[k] !== 'number' || !Number.isFinite(nutrition[k]))
    : nutrientFields;

  const verifiedNumericalValues = nutrition
    ? {
        basis: nutrition.basisLabel || nutrition.basis || 'unknown',
        calories: formatNutrient(nutrition.calories, 'kcal'),
        sugar: formatNutrient(nutrition.sugar, 'g'),
        sodium: nutrition.sodium !== null && nutrition.sodium !== undefined
          ? `${nutrition.sodium} mg`
          : 'not available',
        totalFat: formatNutrient(nutrition.fat, 'g'),
        saturatedFat: formatNutrient(nutrition.saturatedFat, 'g'),
        protein: formatNutrient(nutrition.protein, 'g'),
        fiber: formatNutrient(nutrition.fiber, 'g'),
        carbohydrates: formatNutrient(nutrition.carbohydrates, 'g')
      }
    : null;

  return {
    productName: productInfo.name || null,
    brand: productInfo.brand || null,
    product: formatProductLabel(productInfo) || 'Scanned food product',
    categories: productInfo.categories || null,
    dataSource: productInfo.dataSource || 'ingredients_text',
    deterministicScore: `${analysisResult.score}/10`,
    rating: analysisResult.rating || null,
    scoreBreakdown: analysisResult.scoreBreakdown || null,
    verifiedNumericalValues,
    derivedValues: {
      sodiumDerivedFromSalt: Boolean(nutrition?.sodiumDerived)
    },
    servingNutrition: nutrition?.servingNutrition || null,
    ingredientPresenceFlags: {
      flaggedIngredients: analysisResult.harmfulIngredients || [],
      beneficialIngredients: analysisResult.goodIngredients || []
    },
    missingNutritionalFields,
    uncertainOcrInfo: productInfo.ocrMeta || null,
    personalWarnings: (analysisResult.warnings || [])
      .map(w => (typeof w === 'string' ? w : `${w.condition}: ${w.warning}`))
      .filter(Boolean),
    ingredientsText: ingredientsText ? ingredientsText.substring(0, 800) : 'not available'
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

const isReferenceLimitContext = (text, index) => {
  const window = text.slice(Math.max(0, index - 45), Math.min(text.length, index + 45)).toLowerCase();
  return /\b(daily\s*limit|reference\s*limit|daily\s*reference|recommended\s*limit|app\s*reference|threshold)\b/.test(window);
};

const validateNumericClaims = (text, nutrition) => {
  if (!text) return null;

  const checkMatches = (regex, verifiedVal, label, toleranceFn, unitTransform = (v) => v) => {
    let m;
    const r = new RegExp(regex.source, regex.flags);
    while ((m = r.exec(text)) !== null) {
      if (isReferenceLimitContext(text, m.index)) continue;
      const rawNum = parseFloat(m[1]);
      if (!Number.isFinite(rawNum)) continue;
      const unit = m[2] ? m[2].toLowerCase() : null;
      const claimed = unitTransform(rawNum, unit);
      if (typeof verifiedVal !== 'number' || !Number.isFinite(verifiedVal)) {
        return `invented ${label} value (${m[0].trim()}) when ${label} is unavailable`;
      }
      const tol = toleranceFn(verifiedVal);
      if (Math.abs(claimed - verifiedVal) > tol) {
        return `mismatched ${label} value (${claimed} vs verified ${verifiedVal})`;
      }
    }
    return null;
  };

  // Calories (kcal)
  const calErr = checkMatches(
    /(\d+(?:\.\d+)?)\s*kcal\b/gi,
    nutrition?.calories,
    'calories',
    (v) => Math.max(2, v * 0.05)
  );
  if (calErr) return calErr;

  // Sugar (g)
  const sugarErrA = checkMatches(
    /(?:sugars?|added\s+sugars?)\s*(?:is|are|of|at|:|=)?\s*(\d+(?:\.\d+)?)\s*g\b/gi,
    nutrition?.sugar,
    'sugar',
    () => 0.5
  );
  if (sugarErrA) return sugarErrA;
  const sugarErrB = checkMatches(
    /(\d+(?:\.\d+)?)\s*g\s*(?:of\s+)?(?:total\s+|added\s+)?sugars?\b/gi,
    nutrition?.sugar,
    'sugar',
    () => 0.5
  );
  if (sugarErrB) return sugarErrB;

  // Protein (g)
  const protErrA = checkMatches(
    /(?:proteins?)\s*(?:is|are|of|at|:|=)?\s*(\d+(?:\.\d+)?)\s*g\b/gi,
    nutrition?.protein,
    'protein',
    () => 0.5
  );
  if (protErrA) return protErrA;
  const protErrB = checkMatches(
    /(\d+(?:\.\d+)?)\s*g\s*(?:of\s+)?proteins?\b/gi,
    nutrition?.protein,
    'protein',
    () => 0.5
  );
  if (protErrB) return protErrB;

  // Sodium (mg or g)
  const sodiumTransform = (v, unit) => (unit === 'g' ? v * 1000 : v);
  const sodErrA = checkMatches(
    /(?:sodium)\s*(?:is|are|of|at|:|=)?\s*(\d+(?:\.\d+)?)\s*(mg|g)\b/gi,
    nutrition?.sodium,
    'sodium',
    (v) => Math.max(5, v * 0.05),
    sodiumTransform
  );
  if (sodErrA) return sodErrA;
  const sodErrB = checkMatches(
    /(\d+(?:\.\d+)?)\s*(mg|g)\s*(?:of\s+)?sodium\b/gi,
    nutrition?.sodium,
    'sodium',
    (v) => Math.max(5, v * 0.05),
    sodiumTransform
  );
  if (sodErrB) return sodErrB;

  // Saturated fat (g)
  const satErrA = checkMatches(
    /(?:saturated\s+fat(?:ty\s+acids)?|saturates)\s*(?:is|are|of|at|:|=)?\s*(\d+(?:\.\d+)?)\s*g\b/gi,
    nutrition?.saturatedFat,
    'saturated fat',
    () => 0.5
  );
  if (satErrA) return satErrA;
  const satErrB = checkMatches(
    /(\d+(?:\.\d+)?)\s*g\s*(?:of\s+)?saturated\s+fat(?:ty\s+acids)?\b/gi,
    nutrition?.saturatedFat,
    'saturated fat',
    () => 0.5
  );
  if (satErrB) return satErrB;

  // Total fat (g) — ignore saturated/trans fat phrases
  const fatErrA = checkMatches(
    /(?<!saturated\s+)(?<!trans\s+)\b(?:total\s+)?fat\s*(?:is|are|of|at|:|=)?\s*(\d+(?:\.\d+)?)\s*g\b/gi,
    nutrition?.fat,
    'total fat',
    () => 0.5
  );
  if (fatErrA) return fatErrA;

  // Fiber (g)
  const fibErrA = checkMatches(
    /(?:dietary\s+)?fib(?:er|re)\s*(?:is|are|of|at|:|=)?\s*(\d+(?:\.\d+)?)\s*g\b/gi,
    nutrition?.fiber,
    'fiber',
    () => 0.5
  );
  if (fibErrA) return fibErrA;

  return null;
};

const sanitizeAlternativeReason = (reason) => {
  const cleaned = typeof reason === 'string' ? reason.replace(/\*\*/g, '').trim() : '';
  const hasUnsupportedComparativeClaim = /\b(less sugar|lower sugar|low sugar|no sugar|zero sugar|less sodium|lower sodium|low sodium|less fat|lower fat|fewer calories|lower calories|healthier than|\d+%\s*less)\b/i.test(cleaned);
  if (!cleaned || hasUnsupportedComparativeClaim) {
    return 'General category suggestion; check the package nutrition label to compare ingredients and nutrient levels.';
  }
  return cleaned;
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
  const warningsText = (analysisResult.warnings || []).map(w => `${w.condition || ''} ${w.warning || ''}`.toLowerCase()).join(' ');

  const hasPalmOil =
    /\b(palm oil|palmolein)\b/i.test(ingredientsLower) ||
    harmfulList.some(h => h.includes('palm'));
  const hasPreservatives =
    harmfulList.includes('preservatives') ||
    /\b(benzoate|sorbate|nitrate|sulfite|bht|bha|ins\s*320|e320|preservative)\b/i.test(ingredientsLower);
  const hasArtificialColors =
    harmfulList.includes('artificial colors') ||
    /\b(150d|red\s*40|yellow\s*5|yellow\s*6|blue\s*1|red\s*3|artificial\s*colou?r|fd&c)\b/i.test(ingredientsLower);
  const hasTransFat =
    harmfulList.includes('trans fat') ||
    /\b(trans\s*fat|hydrogenated|partially\s*hydrogenated)\b/i.test(ingredientsLower);

  const nutrition = productInfo.nutrition || null;
  const hasNumericSugar = nutrition && typeof nutrition.sugar === 'number' && Number.isFinite(nutrition.sugar);
  const hasNumericSodium = nutrition && typeof nutrition.sodium === 'number' && Number.isFinite(nutrition.sodium);
  const sugarSupportsHigh =
    (hasNumericSugar && nutrition.sugar > 12) ||
    (!hasNumericSugar && (harmfulList.includes('high sugar') || warningsText.includes('sugar')));
  const sodiumSupportsHigh =
    (hasNumericSodium && nutrition.sodium > 400) ||
    (!hasNumericSodium && (harmfulList.includes('high sodium') || warningsText.includes('sodium')));

  const contradictsFacts = (text) => {
    const t = text.toLowerCase();
    const numericErr = validateNumericClaims(text, nutrition);
    if (numericErr) return numericErr;

    if (!hasPalmOil && /\b(palm oil|palmolein)\b/.test(t)) return 'mentions unverified palm oil';
    if (!hasPreservatives && /\bpreservatives?\b/.test(t) && !/\b(no preservatives?|preservative[- ]free|without preservatives?)\b/.test(t)) {
      return 'mentions unverified preservatives';
    }
    if (!hasArtificialColors && /\b(artificial colou?rs?|synthetic (?:food )?dyes?|artificial food colou?ring)\b/.test(t) && !/\b(no artificial colou?rs?|without artificial colou?rs?)\b/.test(t)) {
      return 'mentions unverified artificial colours';
    }
    if (!hasTransFat && /\b(trans\s*fats?|partially\s*hydrogenated)\b/.test(t) && !/\b(no trans\s*fat|zero trans\s*fat|0\s*g trans\s*fat|free of trans\s*fat)\b/.test(t)) {
      return 'mentions unverified trans fat';
    }
    if (!sugarSupportsHigh && /\b(high sugar|high in sugar|lot of sugar|loaded with sugar|excessive sugar)\b/.test(t)) {
      return 'claims high sugar without supporting nutrient data or high-sugar flag';
    }
    if (!sodiumSupportsHigh && /\b(high sodium|high in sodium|lot of sodium|excessive sodium|very salty)\b/.test(t)) {
      return 'claims high sodium without supporting nutrient data or high-sodium flag';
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
      const description = sanitizeAlternativeReason(item.reason || item.description);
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
      'You are an objective, clear food-label explanation assistant explaining an already-computed food scan.',
      'Write in natural, neutral, user-friendly English—never repetitive, robotic, or preachy.',
      'Do not claim medical credentials or present yourself as a medical or clinical authority.',
      'Avoid cliché openers like "Let me be honest", "Here is the truth", or "Good news!". Never mention "doctor".',
      'STRICT FACTUALITY RULES:',
      '1. Use ONLY the provided JSON facts. Never invent any nutrient numbers, ingredients, scores, or claims.',
      '2. If any nutrient in verifiedNumericalValues is "not available", NEVER output a number for that nutrient.',
      '3. When stating any nutrient number, match the exact verified number and reference basis.',
      '4. Never mention palm oil, preservatives, artificial colours, trans fat, high sugar, or high sodium unless supported by ingredientsText or ingredientPresenceFlags.',
      '5. Never recalculate or state a different score than deterministicScore.',
      '6. For alternatives: suggest up to 2 general options from the EXACT SAME food category (or [] if already high-scoring or category is unclear). Do NOT claim an alternative has lower sugar, sodium, fat, or calories without verified comparison data; tell the user to compare package labels.',
      '7. Return strictly a single JSON object with keys: "summary" (string), "harmfulDetails" (string[]), "goodDetails" (string[]), "alternatives" (array of {"name", "reason"}).'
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
            temperature: 0.35,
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

  if (score >= 7.5 || !text.trim()) {
    return alternatives;
  }

  // CARBONATED SOFT DRINKS / COLA / SODA
  if (/\b(coca-cola|coke|pepsi|cola|soda|carbonated water|soft drink|sprite|fanta|thums up)\b/.test(text)) {
    alternatives.push({
      name: 'Unsweetened Sparkling Water',
      description: 'General beverage suggestion; check the nutrition label to compare sugar and ingredients.',
      link: 'https://www.amazon.in/s?k=Unsweetened+Sparkling+Water'
    });
    alternatives.push({
      name: 'Plain Tender Coconut Water',
      description: 'General beverage suggestion; check the label to confirm ingredients and sugar content.',
      link: 'https://www.amazon.in/s?k=Tender+Coconut+Water'
    });
    return alternatives;
  }

  // MILK / DAIRY BEVERAGES
  if (/\b(toned milk|skim milk|dairy milk|pasteurised.*milk|homogenised.*milk|amul taaza)\b/.test(text)) {
    alternatives.push({
      name: 'Double-Toned or Skim Milk',
      description: 'General dairy-category suggestion; compare total fat and saturated fat per 100 ml on the pack.',
      link: 'https://www.amazon.in/s?k=Double+Toned+Milk'
    });
    return alternatives;
  }

  // BISCUIT / COOKIE
  if (/\b(biscuit|cookie|oreo|parle|marie|digestive|glucose|good day|nutrichoice)\b/.test(text)) {
    alternatives.push({
      name: 'Whole-Wheat Digestive Biscuits',
      description: 'General biscuit-category suggestion; check the label to compare whole-grain content, sugar, and oil type.',
      link: 'https://www.amazon.in/s?k=Whole+Wheat+Digestive+Biscuits'
    });
    alternatives.push({
      name: 'Oats & Multigrain Biscuits',
      description: 'General biscuit-category suggestion; compare fiber, sugar, and saturated fat per 100 g on the pack.',
      link: 'https://www.amazon.in/s?k=Oats+Multigrain+Biscuits'
    });
    return alternatives;
  }

  // CHIPS / NAMKEEN / BHUJIA
  if (/\b(chip|crisp|lays|lay's|bhujia|namkeen|besan|moth dal|potato flakes)\b/.test(text)) {
    alternatives.push({
      name: 'Baked Whole-Grain Chips',
      description: 'General snack-category suggestion; compare total fat, saturated fat, and sodium per 100 g on the label.',
      link: 'https://www.amazon.in/s?k=Baked+Multigrain+Chips'
    });
    alternatives.push({
      name: 'Plain Roasted Chickpeas (Chana)',
      description: 'General savoury snack suggestion; check the nutrition panel for added salt and oil content.',
      link: 'https://www.amazon.in/s?k=Roasted+Chana'
    });
    return alternatives;
  }

  // CHOCOLATE
  if (/\b(chocolate|cocoa|cacao)\b/.test(text)) {
    alternatives.push({
      name: 'Higher-Cocoa Dark Chocolate',
      description: 'General chocolate suggestion; check the nutrition panel to compare sugar and saturated fat per 100 g.',
      link: 'https://www.amazon.in/s?k=Dark+Chocolate'
    });
    return alternatives;
  }

  // BREAD
  if (/\b(bread|bun|pav|toast)\b/.test(text)) {
    alternatives.push({
      name: '100% Whole-Wheat Bread',
      description: 'General bread suggestion; check the ingredients list for whole-wheat flour and compare sodium per 100 g.',
      link: 'https://www.amazon.in/s?k=100+Whole+Wheat+Bread'
    });
    return alternatives;
  }

  // NOODLES / PASTA
  if (/\b(noodle|noodles|maggi|pasta)\b/.test(text)) {
    alternatives.push({
      name: 'Whole-Wheat Atta Noodles',
      description: 'General noodle suggestion; compare sodium, oil type, and saturated fat per 100 g on the label.',
      link: 'https://www.amazon.in/s?k=Whole+Wheat+Atta+Noodles'
    });
    alternatives.push({
      name: 'Millet or Oats Noodles',
      description: 'General noodle suggestion; check labels to compare grain ingredients and seasoning sodium.',
      link: 'https://www.amazon.in/s?k=Millet+Noodles'
    });
    return alternatives;
  }

  // BREAKFAST CEREAL / CORN FLAKES / OATS
  if (/\b(corn flakes|cornflakes|corn grits|cereal|oat|oats|muesli)\b/.test(text)) {
    alternatives.push({
      name: 'Plain Rolled Oats',
      description: 'General breakfast-cereal suggestion; check the label to confirm single-grain ingredients and nutrient values.',
      link: 'https://www.amazon.in/s?k=Plain+Rolled+Oats'
    });
    alternatives.push({
      name: 'Unsweetened Muesli',
      description: 'General breakfast-cereal suggestion; compare added sugars and fiber per 100 g on the pack.',
      link: 'https://www.amazon.in/s?k=Unsweetened+Muesli'
    });
    return alternatives;
  }

  // JUICE
  if (/\b(juice)\b/.test(text)) {
    alternatives.push({
      name: '100% Fruit Juice (Check Label for Added Sugar)',
      description: 'General juice suggestion; check the ingredients list and sugars per 100 ml on the pack.',
      link: 'https://www.amazon.in/s?k=100+Percent+Fruit+Juice'
    });
    return alternatives;
  }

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
  validateNumericClaims,
  sanitizeAlternativeReason,
  buildStructuredFacts,
  getConfiguredModels,
  getAlternativeFromProductType
};