// backend/services/groqService.js - UPDATED WITH ACTIVE GROQ MODELS

const path = require('path');
const Groq = require('groq-sdk');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

let groq = null;

const DEFAULT_PRIMARY_MODEL = 'openai/gpt-oss-120b';
const DEFAULT_FALLBACK_MODELS = ['openai/gpt-oss-20b', 'qwen/qwen3.8-27b'];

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
        apiKey: process.env.GROQ_API_KEY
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

const callWithRetry = async (fn, retries = 3, initialDelay = 1000) => {
  let lastError;
  
  for (let i = 0; i < retries; i++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const isRateLimit = error.status === 429 || error.message?.includes('rate_limit');
      
      if (isRateLimit && i < retries - 1) {
        const waitTime = initialDelay * Math.pow(2, i);
        console.log(`⚠️ Rate limit. Retry in ${waitTime/1000}s...`);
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

const getGroqExplanation = async (ingredientsText, analysisResult, productInfo = {}) => {
  try {
    console.log('\n📡 ===== GROQ API CALL STARTED =====');
    
    const groqClient = initGroq();
    
    if (!groqClient) {
      console.log('⚠️ Groq client not initialized, using fallback');
      return getFallbackExplanation(ingredientsText, analysisResult, productInfo);
    }
    
    let response = null;
    let harmfulDetails = [];
    let goodDetails = [];
    let summary = '';
    let alternatives = [];
    
    const score = analysisResult.score;
    const harmfulIngredients = analysisResult.harmfulIngredients || [];
    const goodIngredients = analysisResult.goodIngredients || [];
    const warnings = (analysisResult.warnings || []).map(w => typeof w === 'string' ? w : w.message).filter(Boolean);
    const productLabel = formatProductLabel(productInfo);
    const isUnhealthy = score < 4;
    
    const activeModels = getConfiguredModels();

    // Try each model in order (primary first, then fallbacks)
    for (let i = 0; i < activeModels.length; i++) {
      const model = activeModels[i];
      console.log(`📡 Trying model: ${model}...`);
      
      try {
        let prompt = `Analyze the following food product and write a clear, natural, human-sounding nutrition insight.
${productLabel ? `\nProduct: ${productLabel}` : ''}
Product ingredients: ${ingredientsText.substring(0, 800)}
Overall score: ${score}/10
Ingredients to watch: ${harmfulIngredients.join(', ') || 'None'}
Beneficial ingredients: ${goodIngredients.join(', ') || 'None'}${warnings.length ? `\nPersonal health notes: ${warnings.join('; ')}` : ''}

Follow these writing rules strictly:
- Sound like an experienced, approachable nutritionist speaking in natural, everyday professional English.
- Never use robotic or cliché openers like "Let me be honest", "Here is the truth", "Good news!", or "As an AI".
- Keep it concise, grounded, and practical—no exaggeration or lecturing.

Use this EXACT format (plain text, no markdown bold):

SUMMARY: (2-3 natural sentences giving a practical verdict on this product—what stands out nutritionally and whether it fits best as an everyday choice or an occasional treat)

HEALTH_DETAILS: (2-3 clear sentences explaining how the key ingredients affect the body—such as blood sugar, sodium/blood pressure, fat quality, or fiber/protein—tailored to any personal health notes above if provided)

ALTERNATIVES: (Suggest 2 specific real product names from the SAME food category available in the Indian market that are genuinely healthier—e.g. if this is instant noodles, suggest healthier noodles; if biscuits, healthier biscuits; if chips, healthier chips.)

Format alternatives exactly like this on new lines:
- Product Name 1 (short, practical reason why it is a better choice)
- Product Name 2 (short, practical reason why it is a better choice)

IMPORTANT: Both alternatives MUST belong to the exact same food category as the scanned item.`;

        const completion = await callWithRetry(async () => {
          return await groqClient.chat.completions.create({
            messages: [
              {
                role: "system",
                content: "You are a knowledgeable, approachable registered nutritionist. Write in natural, fluent, professional everyday English—warm and direct, never robotic, formulaic, or preachy. Avoid cliché phrases like 'Let me be honest', 'Here is the truth', or 'Good news!'. Never mention 'doctor'. Always recommend healthier alternatives within the exact same food category."
              },
              {
                role: "user",
                content: prompt
              }
            ],
            model: model,
            temperature: 0.65,
            max_tokens: 1500,
          });
        }, 2, 1000);
        
        response = completion.choices[0]?.message?.content;
        
        if (response && response.trim().length > 100) {
          console.log(`✅ Success with model: ${model}`);
          
          const cleanSection = (text) => text.replace(/^\*+\s*|\s*\*+$/g, '').replace(/\*\*/g, '').trim();

          // Parse response (handles optional markdown ** wrappers around labels)
          const summaryMatch = response.match(/\*{0,2}SUMMARY:\*{0,2}\s*([\s\S]*?)(?=\*{0,2}HEALTH_DETAILS:|\*{0,2}ALTERNATIVES:|$)/i);
          const healthMatch = response.match(/\*{0,2}HEALTH_DETAILS:\*{0,2}\s*([\s\S]*?)(?=\*{0,2}ALTERNATIVES:|$)/i);
          const alternativesMatch = response.match(/\*{0,2}ALTERNATIVES:\*{0,2}\s*([\s\S]*?)$/i);
          
          summary = summaryMatch && cleanSection(summaryMatch[1])
            ? cleanSection(summaryMatch[1])
            : getFallbackSummary(analysisResult);
          
          if (healthMatch && cleanSection(healthMatch[1])) {
            const healthText = cleanSection(healthMatch[1]);
            if (isUnhealthy) {
              harmfulDetails = [healthText];
            } else {
              goodDetails = [healthText];
            }
          } else {
            harmfulDetails = getHarmfulDetails(harmfulIngredients);
            goodDetails = getGoodDetails(goodIngredients);
          }
          
          // Parse alternatives from Groq response
          if (alternativesMatch) {
            const altText = alternativesMatch[1].trim();
            const altLines = altText.split(/\n/).map(l => l.replace(/^[\s•\-*]+/, '').trim()).filter(line => line.length > 5);
            for (let line of altLines) {
              const cleanedLine = line.replace(/\*\*/g, '').trim();
              let productName = '';
              let description = '';
              const parenMatch = cleanedLine.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
              const dashMatch = cleanedLine.match(/^(.*?)\s+[–—-]\s+(.+)$/);
              if (parenMatch) {
                productName = parenMatch[1].trim();
                description = parenMatch[2].trim();
              } else if (dashMatch) {
                productName = dashMatch[1].trim();
                description = dashMatch[2].trim();
              } else {
                productName = cleanedLine;
                description = 'Healthier alternative';
              }
              if (productName) {
                alternatives.push({
                  name: productName,
                  description: description || 'Healthier alternative',
                  link: `https://www.amazon.in/s?k=${encodeURIComponent(productName)}`
                });
              }
              if (alternatives.length >= 2) break;
            }
          }
          
          break;
        }
      } catch (error) {
        console.log(`⚠️ Model ${model} failed:`, error.message);
        continue;
      }
    }
    
    // If Groq didn't provide alternatives, use fallback
    if (alternatives.length === 0) {
      const altContext = productLabel ? `${productLabel} ${ingredientsText}` : ingredientsText;
      alternatives = getAlternativeFromProductType(altContext, harmfulIngredients, score);
    }
    
    if (response && response.length > 100) {
      return {
        summary: summary,
        harmfulDetails: harmfulDetails,
        goodDetails: goodDetails,
        alternatives: alternatives
      };
    } else {
      console.log('⚠️ All models failed, using fallback');
      return getFallbackExplanation(ingredientsText, analysisResult, productInfo);
    }
    
  } catch (error) {
    console.error('❌ Groq Error:', error.message);
    return getFallbackExplanation(ingredientsText, analysisResult, productInfo);
  }
};

// ============================================================
// PRODUCT TYPE DETECTION & SAME-CATEGORY ALTERNATIVES
// (All your existing fallback functions remain the same)
// ============================================================

function getAlternativeFromProductType(ingredientsText, harmfulIngredients, score) {
  const text = ingredientsText.toLowerCase();
  const alternatives = [];
  
  // BISCUIT / COOKIE
  if (text.includes('biscuit') || text.includes('cookie') || text.includes('oreo') || 
      text.includes('parle') || text.includes('digestive') || text.includes('glucose') ||
      text.includes('marie') || text.includes('good day') || text.includes('nutrichoice')) {
    alternatives.push({
      name: "McVitie's Digestive Biscuits",
      description: "Whole wheat, more fiber, less sugar than cream biscuits",
      link: "https://www.amazon.in/s?k=McVitie%27s+Digestive+Biscuits"
    });
    alternatives.push({
      name: "Britannia NutriChoice Digestive",
      description: "High fiber, multigrain, lower sugar content",
      link: "https://www.amazon.in/s?k=NutriChoice+Digestive+Biscuits"
    });
    return alternatives;
  }
  
  // CHIPS / CRISPS
  else if (text.includes('chip') || text.includes('crisp') || text.includes('lays') || 
           text.includes('potato') || text.includes('namkeen') || text.includes('bhujia')) {
    alternatives.push({
      name: "Baked Lay's Chips",
      description: "75% less fat than regular potato chips, baked not fried",
      link: "https://www.amazon.in/s?k=Baked+Lays+Chips"
    });
    alternatives.push({
      name: "Too Yumm! Baked Chips",
      description: "Baked not fried, multigrain, less oil",
      link: "https://www.amazon.in/s?k=Too+Yumm+Baked+Chips"
    });
    return alternatives;
  }
  
  // CHOCOLATE
  else if (text.includes('chocolate') || text.includes('cocoa') || text.includes('cacao')) {
    alternatives.push({
      name: "Lindt Excellence 70% Dark Chocolate",
      description: "Less sugar, more antioxidants, same chocolate taste",
      link: "https://www.amazon.in/s?k=Lindt+70+Dark+Chocolate"
    });
    alternatives.push({
      name: "Amul Dark Chocolate 55%",
      description: "Indian brand with less sugar and no palm oil",
      link: "https://www.amazon.in/s?k=Amul+Dark+Chocolate"
    });
    return alternatives;
  }
  
  // BREAD
  else if (text.includes('bread') || text.includes('bun') || text.includes('pav') || text.includes('toast')) {
    alternatives.push({
      name: "Whole Wheat Brown Bread",
      description: "More fiber than white bread, same bread",
      link: "https://www.amazon.in/s?k=Whole+Wheat+Bread"
    });
    alternatives.push({
      name: "Multigrain Bread",
      description: "Rich in protein and fiber, healthier than white bread",
      link: "https://www.amazon.in/s?k=Multigrain+Bread"
    });
    return alternatives;
  }
  
  // NOODLES / MAGGI
  else if (text.includes('noodle') || text.includes('maggi') || text.includes('pasta')) {
    alternatives.push({
      name: "Whole Wheat Pasta",
      description: "More fiber, lower glycemic index than white pasta",
      link: "https://www.amazon.in/s?k=Whole+Wheat+Pasta"
    });
    alternatives.push({
      name: "Oats Noodles",
      description: "Oat based, high fiber, lower fat than instant noodles",
      link: "https://www.amazon.in/s?k=Oats+Noodles"
    });
    return alternatives;
  }
  
  // CEREAL / OATS
  else if (text.includes('cereal') || text.includes('cornflakes') || text.includes('oat') || text.includes('muesli')) {
    alternatives.push({
      name: "Kellogg's Oats",
      description: "High fiber, low sugar, heart healthy",
      link: "https://www.amazon.in/s?k=Kellogg+Oats"
    });
    alternatives.push({
      name: "Muesli with Nuts & Seeds",
      description: "Whole grains, nuts, seeds - natural energy, less sugar",
      link: "https://www.amazon.in/s?k=Muesli+Nuts+Seeds"
    });
    return alternatives;
  }
  
  // JUICE / SODA
  else if (text.includes('juice') || text.includes('soda') || text.includes('coke') || text.includes('pepsi')) {
    alternatives.push({
      name: "Raw Pressery Cold Pressed Juice",
      description: "No added sugar, real fruit juice, no preservatives",
      link: "https://www.amazon.in/s?k=Raw+Pressery+Juice"
    });
    alternatives.push({
      name: "Fresh Coconut Water",
      description: "Natural hydration, no sugar, electrolytes",
      link: "https://www.amazon.in/s?k=Fresh+Coconut+Water"
    });
    return alternatives;
  }
  
  // DEFAULT
  else {
    alternatives.push({
      name: "Roasted Makhana (Fox Nuts)",
      description: "Low calorie, high protein, natural crunchy snack",
      link: "https://www.amazon.in/s?k=Roasted+Makhana"
    });
    alternatives.push({
      name: "Mixed Nuts & Seeds",
      description: "Healthy fats, protein, natural energy",
      link: "https://www.amazon.in/s?k=Mixed+Nuts+Seeds"
    });
    return alternatives;
  }
}

function getHarmfulDetails(harmfulIngredients) {
  const details = [];
  if (harmfulIngredients && harmfulIngredients.includes('high sugar')) {
    details.push('Added sugars digest quickly, which can trigger sharp blood sugar spikes followed by energy dips and extra empty calories.');
  }
  if (harmfulIngredients && harmfulIngredients.includes('high sodium')) {
    details.push('Elevated sodium levels can promote water retention and put extra strain on blood pressure over time.');
  }
  if (harmfulIngredients && harmfulIngredients.includes('palm oil')) {
    details.push('Palm oil is relatively high in saturated fat, which can raise LDL (bad) cholesterol if consumed frequently.');
  }
  if (harmfulIngredients && harmfulIngredients.includes('artificial colors')) {
    details.push('Synthetic food dyes add visual appeal without offering any nutritional benefit.');
  }
  if (details.length === 0 && harmfulIngredients && harmfulIngredients.length > 0) {
    let ingredientList = harmfulIngredients.join(', ');
    details.push(`Contains ${ingredientList}, which are best kept to moderate portions in an everyday diet.`);
  }
  return details;
}

function getGoodDetails(goodIngredients) {
  const details = [];
  if (goodIngredients && goodIngredients.includes('fiber')) {
    details.push('Dietary fiber supports healthy digestion, keeps you fuller for longer, and helps steady blood sugar.');
  }
  if (goodIngredients && goodIngredients.includes('protein')) {
    details.push('Protein helps preserve muscle tissue and increases satiety between meals.');
  }
  if (goodIngredients && goodIngredients.includes('whole grains')) {
    details.push('Whole grains provide slower-releasing energy along with natural micronutrients and fiber.');
  }
  if (goodIngredients && goodIngredients.includes('natural ingredients')) {
    details.push('Minimal artificial additives make this a cleaner, less heavily processed choice.');
  }
  if (details.length === 0 && goodIngredients && goodIngredients.length > 0) {
    let ingredientList = goodIngredients.join(', ');
    details.push(`Includes ${ingredientList}, which contribute meaningful nutritional value.`);
  }
  return details;
}

function getFallbackSummary(analysisResult) {
  const score = analysisResult.score;
  const harmful = analysisResult.harmfulIngredients || [];
  
  if (score >= 7) {
    return `This product earns a solid ${score}/10 thanks to a balanced, largely wholesome ingredient list. It fits comfortably into a regular, health-conscious diet.`;
  } else if (score >= 4) {
    const concern = harmful.length > 0
      ? `mainly due to ${harmful.join(', ')}`
      : 'with limited overall nutritional density';
    return `This item lands in the middle at ${score}/10, ${concern}. It works fine as an occasional choice, especially when paired with whole foods.`;
  } else {
    const concern = harmful.length > 0
      ? `driven primarily by ${harmful.join(', ')}`
      : 'due to heavily processed ingredients';
    return `Scoring ${score}/10, this product is best enjoyed only occasionally, ${concern}. Choosing a less processed option will offer better everyday nutrition.`;
  }
}

const getFallbackExplanation = (ingredientsText, analysisResult, productInfo = {}) => {
  const productLabel = formatProductLabel(productInfo);
  const altContext = productLabel ? `${productLabel} ${ingredientsText}` : ingredientsText;
  const alternatives = getAlternativeFromProductType(altContext, analysisResult.harmfulIngredients || [], analysisResult.score);
  
  return {
    summary: getFallbackSummary(analysisResult),
    harmfulDetails: getHarmfulDetails(analysisResult.harmfulIngredients || []),
    goodDetails: getGoodDetails(analysisResult.goodIngredients || []),
    alternatives: alternatives
  };
};

module.exports = { getGroqExplanation };