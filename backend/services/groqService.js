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
      const isTransientJsonValidate = error.status === 400 && error.message?.includes('json_validate_failed');

      if ((isRateLimit || isTransientJsonValidate) && i < retries - 1) {
        const waitTime = isRateLimit ? initialDelay * Math.pow(2, i) : 400;
        console.log(`⚠️ ${isRateLimit ? 'Rate limit' : 'Transient JSON generation cutoff'}. Retry in ${waitTime / 1000}s...`);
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

  // Calories / energy (kcal, calories, cal, or kJ converted via kJ / 4.184)
  const sep = '(?:[:=\\-–—~(]|\\s+(?:is|are|of|at|approx\\.?|about|around|only|just|under|less\\s+than|over|up\\s+to)){0,3}\\s*';
  const energyTransform = (v, unit) => (unit === 'kj' ? v / 4.184 : v);
  const calErrA = checkMatches(
    /(\d+(?:\.\d+)?)\s*[-]?\s*(kj|kcal|calories?|cals?)\b/gi,
    nutrition?.calories,
    'calories',
    (v) => Math.max(3, v * 0.05),
    energyTransform
  );
  if (calErrA) return calErrA;
  const calErrB = checkMatches(
    new RegExp(`\\b(?:calories?|energy)\\s*${sep}(\\d+(?:\\.\\d+)?)\\s*(kj|kcal|calories?|cals?)?\\b`, 'gi'),
    nutrition?.calories,
    'calories',
    (v) => Math.max(3, v * 0.05),
    energyTransform
  );
  if (calErrB) return calErrB;

  // Reference-basis mismatch check: never let AI describe per_serving as per 100g/ml or per_100ml as per 100g/serving
  const hasNutrition = nutrition && typeof nutrition === 'object';
  if (hasNutrition && nutrition.basis) {
    const t = text.toLowerCase();
    const mentionsPer100g = /\bper\s*100\s*g\b/.test(t);
    const mentionsPer100ml = /\bper\s*100\s*ml\b/.test(t);
    const mentionsPerServing = /\bper\s*serv(?:e|ing)\b/.test(t);
    const hasServing = Boolean(nutrition.servingNutrition);

    if (nutrition.basis === 'per_serving' && (mentionsPer100g || mentionsPer100ml)) {
      return 'mismatched reference basis (claimed per 100g/ml when only per-serving data is available)';
    }
    if (nutrition.basis === 'per_100ml' && mentionsPer100g) {
      return 'mismatched reference basis (claimed per 100g when data is per 100ml)';
    }
    if (nutrition.basis === 'per_100g' && mentionsPer100ml) {
      return 'mismatched reference basis (claimed per 100ml when data is per 100g)';
    }
    if ((nutrition.basis === 'per_100g' || nutrition.basis === 'per_100ml') && mentionsPerServing && !hasServing) {
      return 'mismatched reference basis (claimed per serving without verified per-serving data)';
    }
  }

  // Sugar (g / grams)
  const sugarErrA = checkMatches(
    new RegExp(`(?:total\\s+|added\\s+)?sugars?\\s*${sep}(\\d+(?:\\.\\d+)?)\\s*(?:g|grams?)\\b`, 'gi'),
    nutrition?.sugar,
    'sugar',
    () => 0.5
  );
  if (sugarErrA) return sugarErrA;
  const sugarErrB = checkMatches(
    /(\d+(?:\.\d+)?)\s*(?:g|grams?)\s*(?:of\s+)?(?:total\s+|added\s+)?sugars?\b/gi,
    nutrition?.sugar,
    'sugar',
    () => 0.5
  );
  if (sugarErrB) return sugarErrB;

  // Protein (g / grams)
  const protErrA = checkMatches(
    new RegExp(`(?:proteins?)\\s*${sep}(\\d+(?:\\.\\d+)?)\\s*(?:g|grams?)\\b`, 'gi'),
    nutrition?.protein,
    'protein',
    () => 0.5
  );
  if (protErrA) return protErrA;
  const protErrB = checkMatches(
    /(\d+(?:\.\d+)?)\s*(?:g|grams?)\s*(?:of\s+)?proteins?\b/gi,
    nutrition?.protein,
    'protein',
    () => 0.5
  );
  if (protErrB) return protErrB;

  // Sodium (mg / g / milligrams / grams)
  const sodiumTransform = (v, unit) => (unit === 'g' || unit === 'gram' || unit === 'grams' ? v * 1000 : v);
  const sodErrA = checkMatches(
    new RegExp(`(?:sodium)\\s*${sep}(\\d+(?:\\.\\d+)?)\\s*(mg|g|milligrams?|grams?)\\b`, 'gi'),
    nutrition?.sodium,
    'sodium',
    (v) => Math.max(5, v * 0.05),
    sodiumTransform
  );
  if (sodErrA) return sodErrA;
  const sodErrB = checkMatches(
    /(\d+(?:\.\d+)?)\s*(mg|g|milligrams?|grams?)\s*(?:of\s+)?sodium\b/gi,
    nutrition?.sodium,
    'sodium',
    (v) => Math.max(5, v * 0.05),
    sodiumTransform
  );
  if (sodErrB) return sodErrB;

  // Saturated fat (g / grams)
  const satErrA = checkMatches(
    new RegExp(`(?:sat(?:urated)?[\\s\\-\\u2011]+fat(?:ty\\s+acids)?|saturates)\\s*${sep}(\\d+(?:\\.\\d+)?)\\s*(?:g|grams?)\\b`, 'gi'),
    nutrition?.saturatedFat,
    'saturated fat',
    () => 0.5
  );
  if (satErrA) return satErrA;
  const satErrB = checkMatches(
    /(\d+(?:\.\d+)?)\s*(?:g|grams?)\s*(?:of\s+)?(?:sat(?:urated)?[\s\-\u2011]+fat(?:ty\s+acids)?|saturates)\b/gi,
    nutrition?.saturatedFat,
    'saturated fat',
    () => 0.5
  );
  if (satErrB) return satErrB;

  // Total fat (g / grams) — ignore saturated/unsaturated/trans fat phrases (including hyphenated or parenthetical forms)
  const fatErrA = checkMatches(
    new RegExp(`(?<!saturated[\\s\\-\\u2011]+)(?<!sat[\\s\\-\\u2011]+)(?<!unsaturated[\\s\\-\\u2011]+)(?<!trans[\\s\\-\\u2011]+)\\b(?:total\\s+)?fat\\s*${sep}(\\d+(?:\\.\\d+)?)\\s*(?:g|grams?)\\b(?!\\s*(?:saturated|saturates|trans)\\b)`, 'gi'),
    nutrition?.fat,
    'total fat',
    () => 0.5
  );
  if (fatErrA) return fatErrA;
  const fatErrB = checkMatches(
    /(\d+(?:\.\d+)?)\s*(?:g|grams?)\s*(?:of\s+)?(?:total\s+)?fat\b/gi,
    nutrition?.fat,
    'total fat',
    () => 0.5
  );
  if (fatErrB) return fatErrB;

  // Fiber (g / grams)
  const fibErrA = checkMatches(
    new RegExp(`(?:dietary\\s+)?fib(?:er|re)\\s*${sep}(\\d+(?:\\.\\d+)?)\\s*(?:g|grams?)\\b`, 'gi'),
    nutrition?.fiber,
    'fiber',
    () => 0.5
  );
  if (fibErrA) return fibErrA;
  const fibErrB = checkMatches(
    /(\d+(?:\.\d+)?)\s*(?:g|grams?)\s*(?:of\s+)?(?:dietary\s+)?fib(?:er|re)\b/gi,
    nutrition?.fiber,
    'fiber',
    () => 0.5
  );
  if (fibErrB) return fibErrB;

  return null;
};

const COMPARATIVE_CLAIM_PATTERNS = [
  { key: 'sugar', regex: /\b(less|lower|reduced)(?:\s+in)?\s+(?:added\s+)?sugars?\b|\bno\s+(?:added\s+)?sugar\b|\bzero\s+sugar\b|\bsugar[- ]?free\b/i, comparator: 'lower' },
  { key: 'sodium', regex: /\b(less|lower|reduced)(?:\s+in)?\s+(?:sodium|salt)\b|\blow\s+(?:sodium|salt)\b|\bsalt[- ]?free\b/i, comparator: 'lower' },
  { key: 'saturatedFat', regex: /\b(less|lower|reduced)(?:\s+in)?\s+sat(?:urated)?\s+fat\b/i, comparator: 'lower' },
  { key: 'fat', regex: /\b(less|lower|reduced)(?:\s+in)?\s+(?:total\s+)?fat\b|\bfat[- ]?free\b/i, comparator: 'lower' },
  { key: 'calories', regex: /\b(fewer|less|lower|reduced)(?:\s+in)?\s+calories\b|\bzero\s+calories\b|\bcalorie[- ]?free\b/i, comparator: 'lower' },
  { key: 'protein', regex: /\b(more|higher)(?:\s+in)?\s+protein\b/i, comparator: 'higher' },
  { key: 'fiber', regex: /\b(more|higher)(?:\s+in)?\s+fib(?:er|re)\b/i, comparator: 'higher' }
];

const GENERAL_UNVERIFIED_PATTERN = /\b(healthier(?:\s+(?:than|option|choice|alternative|swap|pick))?|better\s+for\s+you(?:\s+than)?|better\s+choice|much\s+healthier|no\s+(?:added\s+)?palm\s+oil|avoids?\s+palm\s+oil|without\s+palm\s+oil|\d+(?:\.\d+)?%\s*(?:less|lower|fewer|reduced|more|higher)(?:\s+(?:in|of))?\s+(?:sugar|sugars|sodium|salt|fat|saturated fat|sat fat|calories|protein|fiber|fibre))\b/i;

const GENERAL_ALT_FALLBACK = 'General suggestion (nutritional comparison not verified); check the package nutrition label before choosing.';

const stripUnsupportedClaimsFromName = (rawName) => {
  if (!rawName || typeof rawName !== 'string') return '';
  let cleaned = rawName
    .replace(/\([^)]*(?:\d+\s*[-]?\s*(?:kj|kcal|cals?|calories?)|\bsugar\b|\bsodium\b|\bsalt\b|\bfat\b|\bprotein\b|\bfib(?:er|re)\b|\bless\b|\blower\b|\bfewer\b|\breduced\b|\bmore\b|\bhigher\b|\bhealthier\b)[^)]*\)/gi, '')
    .replace(/\b\d+(?:\.\d+)?%\s*(?:less|lower|fewer|reduced|more|higher)(?:\s+(?:in|of))?\s+(?:total\s+|added\s+|sat(?:urated)?\s+)?(?:sugars?|sodium|salt|fat|calories?|protein|fib(?:er|re))\b/gi, '')
    .replace(/\b\d+(?:\.\d+)?\s*[-]?\s*(?:kj|kcal|cals?|calories?)\b/gi, '')
    .replace(/\b\d+(?:\.\d+)?\s*(?:g|grams?|mg|milligrams?)\s*(?:of\s+)?(?:total\s+|added\s+|sat(?:urated)?\s+)?(?:sugars?|sodium|fat|protein|fib(?:er|re))\b/gi, '')
    .replace(/\b(?:much\s+healthier|healthier(?:\s+(?:option|choice|alternative|swap|pick))?|better\s+for\s+you|better\s+choice|(?:less|lower|reduced)(?:\s+in)?\s+(?:added\s+)?sugars?|(?:no\s+(?:added\s+)?|zero[- ]?)sugar|sugar[- ]?free|(?:less|lower|reduced|low)(?:\s+in)?\s+(?:sodium|salt)|salt[- ]?free|(?:less|lower|reduced)(?:\s+in)?\s+(?:total\s+|sat(?:urated)?\s+)?fat|fat[- ]?free|(?:fewer|less|lower|reduced)(?:\s+in)?\s+calories|(?:zero[- ]?|calorie[- ]?free)|(?:more|higher)(?:\s+in)?\s+(?:protein|fib(?:er|re)))\b/gi, '')
    .replace(/\b(?:with|only|just|approx\.?|about|under|and|contains|provides)\s*$/i, '')
    .replace(/^\s*(?:with|and|for)\b\s*/i, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s\-–,:]+|[\s\-–,:]+$/g, '')
    .trim();
  return cleaned;
};

const extractServingAmount = (servingSize) => {
  if (!servingSize || typeof servingSize !== 'string') return null;
  const m = servingSize.match(/(\d+(?:\.\d+)?)\s*(g|ml)\b/i);
  return m ? { value: parseFloat(m[1]), unit: m[2].toLowerCase() } : null;
};

const detectAlternativeCategory = (text) => {
  const t = (text || '').toLowerCase();
  if (/\b(toned milk|skim milk|skimmed milk|double-toned|double toned|dairy milk|cow milk|almond milk|oat milk|soy milk|slim 'n' trim|mother dairy)\b/.test(t)) return 'milk';
  if (/\b(coca-cola|coke|pepsi|cola|soda|carbonated water|soft drink|sparkling water|coconut water|paper boat|perrier|juice|raw pressery|b natural|beverage)\b/.test(t)) return 'beverage';
  if (/\b(noodle|noodles|maggi|pasta|vermicelli|patanjali atta|yippee|slurrp farm)\b/.test(t)) return 'noodles';
  if (/\b(biscuit|biscuits|cookie|cookies|oreo|parle|marie|digestive|nutrichoice|mcvitie|cracker)\b/.test(t)) return 'biscuits';
  if (/\b(corn flakes|cornflakes|muesli|rolled oats|white oats|quaker|bagrry|saffola|breakfast cereal|granola|cereal)\b/.test(t)) return 'cereal';
  if (/\b(chip|chips|crisp|crisps|lays|lay's|bhujia|namkeen|makhana|farmley|too yumm|kettle studio|roasted chickpeas|popcorn)\b/.test(t)) return 'snacks';
  if (/\b(bread|bun|pav|toast|harvest gold)\b/.test(t)) return 'bread';
  if (/\b(chocolate|dark chocolate|lindt|amul dark)\b/.test(t)) return 'chocolate';
  return null;
};

const isGenericPlaceholderName = (name) => {
  const t = (name || '').trim().toLowerCase();
  if (!t || t.length < 3) return true;
  return /^(?:other\s+brand|another\s+(?:brand|plain|chip|biscuit|noodle|product|option)|generic\s+|unbranded\s+|brand\s+[a-z0-9]\b|product\s+[a-z0-9]\b|placeholder)/i.test(t) ||
    /\b(?:brand\s*x|brand\s*y|other\s+brand|store\s+brand|any\s+local\s+brand)\b/i.test(t);
};

const capitalizeSentence = (text) => {
  if (!text || typeof text !== 'string') return '';
  const trimmed = text.trim();
  if (!trimmed) return '';
  const letters = trimmed.replace(/[^a-zA-Z]/g, '');
  const upperCount = (trimmed.match(/[A-Z]/g) || []).length;
  const normalized = letters.length > 8 && upperCount / letters.length > 0.7
    ? trimmed.toLowerCase()
    : trimmed;
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
};

const buildProductRedirectLink = (productName) =>
  `https://www.amazon.in/s?k=${encodeURIComponent(productName).replace(/%20/g, '+')}`;

const validateAlternativeEntry = (item, scannedNutrition = null, productContextText = '') => {
  if (!item || typeof item !== 'object') return null;
  const cleanText = (s) => (typeof s === 'string' ? s.replace(/\*\*/g, '').trim() : '');
  const rawName = cleanText(item.name);
  if (!rawName || rawName.length < 3 || isGenericPlaceholderName(rawName)) return null;

  // Reject cross-category recommendations across distinct categories (noodles, biscuits, beverages, snacks, milk, cereal)
  const scannedCategory = detectAlternativeCategory(productContextText);
  const altCategory = detectAlternativeCategory(rawName);
  if (scannedCategory && altCategory && scannedCategory !== altCategory) {
    return null;
  }

  const rawReason = cleanText(item.reason || item.description || item.summary || item.nutritionSummary);
  const allAltProseFields = [rawName, item.reason, item.description, item.summary, item.nutritionSummary]
    .map(cleanText)
    .filter(Boolean);
  const altNutrition = item.verifiedNutrition || null;
  const hasVerifiedAltNutrition = Boolean(
    altNutrition &&
    typeof altNutrition === 'object' &&
    altNutrition.basis &&
    altNutrition.basis !== 'unknown'
  );
  const scannedServingAmt = scannedNutrition?.basis === 'per_serving' ? extractServingAmount(scannedNutrition.servingSize) : null;
  const altServingAmt = altNutrition?.basis === 'per_serving' ? extractServingAmount(altNutrition.servingSize) : null;
  const servingSizesCompatible = !(
    scannedServingAmt &&
    altServingAmt &&
    (scannedServingAmt.unit !== altServingAmt.unit || Math.abs(scannedServingAmt.value - altServingAmt.value) > 0.5)
  );

  const sameBasis = Boolean(
    hasVerifiedAltNutrition &&
    scannedNutrition &&
    scannedNutrition.basis &&
    scannedNutrition.basis !== 'unknown' &&
    scannedNutrition.basis === altNutrition.basis &&
    servingSizesCompatible
  );

  const combinedText = [...new Set(allAltProseFields)].join(' ').trim();
  const normalizedAltText = combinedText.replace(/[\u2010-\u2015\u2212-]/g, ' ');
  const standaloneNumErr = validateNumericClaims(combinedText, hasVerifiedAltNutrition ? altNutrition : null);
  const hasAnyStandaloneNumberClaim = Boolean(validateNumericClaims(combinedText, null));

  const pctRegex = /(\d+(?:\.\d+)?)%\s*(less|lower|fewer|reduced|more|higher)(?:\s+(?:in|of))?\s+(sugar|sugars|sodium|salt|fat|saturated fat|sat fat|calories|protein|fiber|fibre)/gi;
  const pctMatches = [];
  let pm;
  while ((pm = pctRegex.exec(normalizedAltText)) !== null) {
    pctMatches.push(pm);
  }

  const matchedComparatives = COMPARATIVE_CLAIM_PATTERNS.filter(p => p.regex.test(normalizedAltText));
  const hasHealthClaim = GENERAL_UNVERIFIED_PATTERN.test(normalizedAltText);
  const hasAnyClaim = hasAnyStandaloneNumberClaim || matchedComparatives.length > 0 || pctMatches.length > 0 || hasHealthClaim;

  if (!hasAnyClaim && rawReason) {
    return {
      name: rawName,
      description: capitalizeSentence(rawReason),
      link: buildProductRedirectLink(rawName),
      isGeneralSuggestion: true,
      comparisonVerified: false
    };
  }

  // Verify standalone numeric claims against verified altNutrition, and comparative/% claims against same-basis scannedNutrition
  if (hasVerifiedAltNutrition && standaloneNumErr === null) {
    const needsComparison = matchedComparatives.length > 0 || pctMatches.length > 0;
    let allVerified = !needsComparison || sameBasis;

    if (allVerified && needsComparison) {
      const fieldMap = {
        sugar: 'sugar', sugars: 'sugar',
        sodium: 'sodium', salt: 'sodium',
        fat: 'fat', 'saturated fat': 'saturatedFat', 'sat fat': 'saturatedFat',
        calories: 'calories', protein: 'protein',
        fiber: 'fiber', fibre: 'fiber'
      };

      for (const m of pctMatches) {
        const claimedPct = parseFloat(m[1]);
        const dir = m[2].toLowerCase();
        const field = fieldMap[m[3].toLowerCase()];
        const baseVal = field ? scannedNutrition[field] : null;
        const altVal = field ? altNutrition[field] : null;
        if (typeof baseVal !== 'number' || typeof altVal !== 'number' || baseVal <= 0) {
          allVerified = false;
          break;
        }
        const isReduction = ['less', 'lower', 'fewer', 'reduced'].includes(dir);
        const actualPct = isReduction
          ? ((baseVal - altVal) / baseVal) * 100
          : ((altVal - baseVal) / baseVal) * 100;
        if (actualPct <= 0 || Math.abs(actualPct - claimedPct) > 2.5) {
          allVerified = false;
          break;
        }
      }

      if (allVerified) {
        for (const comp of matchedComparatives) {
          const baseVal = scannedNutrition[comp.key];
          const altVal = altNutrition[comp.key];
          if (typeof baseVal !== 'number' || typeof altVal !== 'number') {
            allVerified = false;
            break;
          }
          if (comp.comparator === 'lower' && !(altVal < baseVal)) {
            allVerified = false;
            break;
          }
          if (comp.comparator === 'higher' && !(altVal > baseVal)) {
            allVerified = false;
            break;
          }
        }
      }
    }

    const unsupportedHealthHype = /\b(healthier(?:\s+(?:than|option|choice|alternative|swap|pick))?|better\s+for\s+you(?:\s+than)?|better\s+choice|much\s+healthier|no\s+(?:added\s+)?palm\s+oil|avoids?\s+palm\s+oil|without\s+palm\s+oil)\b/i.test(normalizedAltText) && !(sameBasis && needsComparison && allVerified);
    if (allVerified && !unsupportedHealthHype && rawReason) {
      return {
        name: rawName,
        description: capitalizeSentence(rawReason),
        link: buildProductRedirectLink(rawName),
        isGeneralSuggestion: false,
        comparisonVerified: Boolean(sameBasis && needsComparison)
      };
    }
  }

  // Fallback for unverified claims: strip unsupported numeric/comparative statements from both name and description
  const safeName = stripUnsupportedClaimsFromName(rawName);
  if (!safeName || safeName.length < 3 || isGenericPlaceholderName(safeName)) return null;

  return {
    name: safeName,
    description: GENERAL_ALT_FALLBACK,
    link: buildProductRedirectLink(safeName),
    isGeneralSuggestion: true,
    comparisonVerified: false
  };
};

const sanitizeAlternativeReason = (reason, scannedNutrition = null, altVerifiedNutrition = null) => {
  const res = validateAlternativeEntry(
    { name: 'Alternative', reason, verifiedNutrition: altVerifiedNutrition },
    scannedNutrition,
    ''
  );
  return res ? res.description : GENERAL_ALT_FALLBACK;
};

const parseAndValidateAiResponse = (rawContent, ingredientsText, analysisResult, productInfo = {}) => {
  const parsed = extractJsonObject(rawContent);
  if (!parsed || typeof parsed !== 'object') {
    return { valid: false, isJson: false, reason: 'Response was not valid JSON' };
  }

  const cleanText = (s) => (typeof s === 'string' ? s.replace(/\*\*/g, '').trim() : '');
  const summary = cleanText(parsed.summary);
  if (!summary || summary.length < 20) {
    return { valid: false, isJson: true, reason: 'Missing or too short summary' };
  }

  const ingredientsLower = (ingredientsText || '').toLowerCase();
  const harmfulList = (analysisResult.harmfulIngredients || []).map(x => String(x).toLowerCase());

  const hasPalmOil = /\b(palm oil|palmolein)\b/i.test(ingredientsLower);
  const hasPreservatives =
    harmfulList.includes('preservatives') ||
    /\b(benzoate|sorbate|nitrate|sulfite|bht|bha|ins\s*320|e320|preservative)\b/i.test(ingredientsLower);
  const hasArtificialColors =
    harmfulList.includes('artificial colors') ||
    /\b(150d|red\s*40|yellow\s*5|yellow\s*6|blue\s*1|red\s*3|artificial\s*colou?r|fd&c)\b/i.test(ingredientsLower);
  const hasTransFat =
    harmfulList.includes('trans fat') ||
    /\b(trans\s*fat|hydrogenated|partially\s*hydrogenated)\b/i.test(ingredientsLower);
  const hasRefinedFlour =
    harmfulList.includes('refined flour') ||
    /\b(maida|refined\s*wheat(?:\s*flour)?|white\s*flour|all[- ]purpose\s*flour|enriched\s*flour)\b/i.test(ingredientsLower);
  const hasAddedSugarIngredient =
    /\b(sugar|sucrose|glucose|fructose|corn\s*syrup|invert\s*sugar|dextrose|maltose|honey|molasses)\b/i.test(ingredientsLower) &&
    !/\b(no added sugar|no sugar|sugar[- ]?free)\b/i.test(ingredientsLower);
  const hasMsgOrSweetener =
    harmfulList.includes('additives') ||
    /\b(monosodium\s*glutamate|msg|aspartame|saccharin|sucralose|acesulfame|flavour\s*enhancers?|flavor\s*enhancers?|627|631)\b/i.test(ingredientsLower);

  const nutrition = productInfo.nutrition || null;
  const activeNutrition =
    nutrition?.basis === 'per_serving' && nutrition?.servingNutrition
      ? { ...nutrition.servingNutrition, basis: 'per_serving' }
      : nutrition;

  const hasNumericSugar = activeNutrition && typeof activeNutrition.sugar === 'number' && Number.isFinite(activeNutrition.sugar);
  const hasNumericSodium = activeNutrition && typeof activeNutrition.sodium === 'number' && Number.isFinite(activeNutrition.sodium);
  const hasNumericSatFat = activeNutrition && typeof activeNutrition.saturatedFat === 'number' && Number.isFinite(activeNutrition.saturatedFat);

  const isBeverage = analysisResult?.scoreBreakdown?.productType === 'beverage' || activeNutrition?.basis === 'per_100ml';
  const sugarHighThreshold = isBeverage ? 6 : 12;

  // High-quantity claims require verified numeric nutrient evidence (never inferred solely from ingredient name when value is null)
  const sugarSupportsHigh = hasNumericSugar && activeNutrition.basis !== 'per_serving' && activeNutrition.sugar > sugarHighThreshold;
  const sodiumSupportsHigh = hasNumericSodium && activeNutrition.basis !== 'per_serving' && activeNutrition.sodium > 400;
  const satFatSupportsHighOrMod = hasNumericSatFat && activeNutrition.basis !== 'per_serving' && activeNutrition.saturatedFat > 5;

  const contradictsFacts = (text) => {
    const t = text.toLowerCase();
    const numericErr = validateNumericClaims(text, activeNutrition);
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
    if (!hasRefinedFlour && /\b(maida|refined\s*wheat\s*flour|refined\s*flour|white\s*flour)\b/.test(t)) {
      return 'mentions unverified refined flour';
    }
    if (!hasMsgOrSweetener && /\b(monosodium\s*glutamate|\bmsg\b|aspartame|sucralose|saccharin)\b/.test(t)) {
      return 'mentions unverified additives';
    }
    if (!hasAddedSugarIngredient && /\b(added\s+sugars?|contains\s+sugar\s+as\s+an\s+ingredient|sugar\s+is\s+(?:an\s+)?ingredient)\b/.test(t)) {
      return 'mentions unverified added sugar ingredient';
    }
    if (!sugarSupportsHigh && /\b(high sugar|high in sugar|high sugar content|sugar content is high|sugar levels? (?:is|are) high|lot of sugar|loaded with sugar|excessive sugar|high\s+(?:sodium|salt|calories|fat|saturated\s+fat)\s+and\s+(?:added\s+)?sugar)\b/.test(t)) {
      return 'claims high sugar without verified high numeric sugar quantity';
    }
    if (!sodiumSupportsHigh && /\b(high sodium|high in sodium|high sodium content|sodium content is high|sodium levels? (?:is|are) high|lot of sodium|excessive sodium|very salty|high salt|salt content is high|high\s+(?:sugar|calories|fat|saturated\s+fat)\s+and\s+(?:sodium|salt))\b/.test(t)) {
      return 'claims high sodium without verified high numeric sodium quantity';
    }
    if (!satFatSupportsHighOrMod && /\b((?:high|moderate|elevated|excessive)\s+(?:in\s+)?saturated\s+fat|saturated\s+fat\s+(?:is|content\s+is|levels?\s+(?:is|are))\s+(?:high|moderate|elevated|excessive))\b/.test(t)) {
      return 'claims high/moderate saturated fat without verified saturated fat quantity';
    }
    return null;
  };

  const summaryContradiction = contradictsFacts(summary);
  if (summaryContradiction) {
    return { valid: false, isJson: true, reason: `Fact contradiction in summary: ${summaryContradiction}` };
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
  const productContextText = `${formatProductLabel(productInfo)} ${productInfo.categories || ''} ${ingredientsText || ''}`;
  if (Array.isArray(parsed.alternatives)) {
    for (const item of parsed.alternatives) {
      const validatedAlt = validateAlternativeEntry(item, activeNutrition, productContextText);
      if (validatedAlt) {
        alternatives.push(validatedAlt);
      }
      if (alternatives.length >= 2) break;
    }
  }

  return {
    valid: true,
    isJson: true,
    data: {
      summary,
      harmfulDetails: harmfulDetails.length > 0 ? harmfulDetails : getHarmfulDetails(analysisResult.harmfulIngredients || [], activeNutrition),
      goodDetails: goodDetails.length > 0 ? goodDetails : getGoodDetails(analysisResult.goodIngredients || [], activeNutrition),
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
      'You are an AI-powered nutritional information assistant explaining an already-computed food scan.',
      'Write in natural, neutral, user-friendly English—never repetitive, robotic, or preachy.',
      'Do NOT describe yourself as a registered nutritionist, dietitian, or medical/clinical professional, and never mention "doctor".',
      'Avoid cliché openers like "Let me be honest", "Here is the truth", or "Good news!".',
      'STRICT FACTUALITY RULES:',
      '1. Use ONLY the provided JSON facts. Never invent any nutrient numbers, ingredients, scores, or health claims.',
      '2. Separate ingredient presence from nutrient quantity: if sugar, sodium, or saturated fat is "not available", you may note the ingredient is listed (if present in ingredientsText), e.g., "This product contains sugar as an ingredient, but its quantity could not be established." NEVER call it "high sugar", "high sodium", or "high/moderate saturated fat" without verified numerical quantities.',
      '3. When stating any nutrient number, match the exact verified number and its exact reference basis (per 100 g, per 100 ml, or per serving).',
      '4. Never mention palm oil, preservatives, artificial colours, trans fat, refined flour, or added sugar unless supported by ingredientsText or ingredientPresenceFlags. Never infer ingredients from product name or category.',
      '5. Never recalculate or state a different score than deterministicScore.',
      '6. For alternatives: suggest up to 2 real branded Indian products from the same category (preferring oven-baked or whole-grain style options such as "Too Yumm! Baked Multigrain Chips", "Britannia NutriChoice Digestive Biscuits", "Patanjali Atta Noodles Classic", "Quaker Rolled Oats", "Paper Boat Coconut Water") — or [] if deterministicScore >= 7.5. Avoid vague placeholders ("Other brand...", "Brand X", "Baked potato chips"). Write each "reason" in normal sentence case as a general label-comparison suggestion without unverified numbers, % reductions, or lower sugar/sodium/fat claims.',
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
            temperature: 0.3,
            max_tokens: 2500
          });
        }, 2, 1000);

        const rawContent = completion?.choices?.[0]?.message?.content;
        const validated = parseAndValidateAiResponse(rawContent, ingredientsText, analysisResult, productInfo);

        const enrichAlternativesIfNeeded = (data) => {
          if (data.alternatives.length === 0 && analysisResult.score < 7.5 && options.fillCategoryFallback !== false) {
            const altContext = `${formatProductLabel(productInfo)} ${productInfo.categories || ''} ${ingredientsText || ''}`;
            const categoryAlts = getAlternativeFromProductType(altContext, analysisResult.harmfulIngredients || [], analysisResult.score);
            if (categoryAlts.length > 0) {
              return { ...data, alternatives: categoryAlts };
            }
          }
          return data;
        };

        if (validated.valid) {
          console.log(`✅ Success with model: ${model}`);
          return {
            ...enrichAlternativesIfNeeded(validated.data),
            modelUsed: model
          };
        }

        // Controlled corrective retry on the same model when JSON violated factual validation
        if (validated.isJson && options.allowCorrectiveRetry !== false) {
          console.log(`⚠️ Model ${model} failed factual validation (${validated.reason}); attempting controlled corrective retry...`);
          const retryCompletion = await callWithRetry(async () => {
            return await groqClient.chat.completions.create({
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt },
                { role: 'assistant', content: String(rawContent || '') },
                {
                  role: 'user',
                  content: `Your JSON failed factual validation: ${validated.reason}. Rewrite strictly using ONLY verified facts, keeping missing quantities marked unavailable and avoiding unsupported high/comparative claims.`
                }
              ],
              model,
              response_format: { type: 'json_object' },
              temperature: 0.2,
              max_tokens: 2500
            });
          }, 1, 1000);

          const retryContent = retryCompletion?.choices?.[0]?.message?.content;
          const retryValidated = parseAndValidateAiResponse(retryContent, ingredientsText, analysisResult, productInfo);
          if (retryValidated.valid) {
            console.log(`✅ Corrective retry succeeded with model: ${model}`);
            return {
              ...enrichAlternativesIfNeeded(retryValidated.data),
              modelUsed: model
            };
          }
          console.log(`⚠️ Model ${model} corrective retry also failed (${retryValidated.reason}), trying next model...`);
        } else {
          console.log(`⚠️ Model ${model} returned invalid/inconsistent output (${validated.reason}), trying next model...`);
        }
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
      name: 'Paper Boat Coconut Water',
      description: 'Specific beverage suggestion in the same category; check the nutrition label to compare ingredients and sugar content.',
      link: buildProductRedirectLink('Paper Boat Coconut Water'),
      isGeneralSuggestion: true,
      comparisonVerified: false
    });
    alternatives.push({
      name: 'Perrier Sparkling Natural Mineral Water',
      description: 'Specific beverage suggestion in the same category; review the package label to confirm ingredients and sugar content.',
      link: buildProductRedirectLink('Perrier Sparkling Natural Mineral Water'),
      isGeneralSuggestion: true,
      comparisonVerified: false
    });
    return alternatives;
  }

  // MILK / DAIRY BEVERAGES
  if (/\b(toned milk|skim milk|dairy milk|pasteurised.*milk|homogenised.*milk|amul taaza)\b/.test(text)) {
    alternatives.push({
      name: "Amul Slim 'n' Trim Skimmed Milk",
      description: 'Specific dairy-category suggestion; compare total fat and saturated fat per 100 ml on the pack.',
      link: buildProductRedirectLink("Amul Slim 'n' Trim Skimmed Milk"),
      isGeneralSuggestion: true,
      comparisonVerified: false
    });
    alternatives.push({
      name: 'Mother Dairy Double Toned Milk',
      description: 'Specific dairy-category suggestion; compare total fat and saturated fat per 100 ml on the pack.',
      link: buildProductRedirectLink('Mother Dairy Double Toned Milk'),
      isGeneralSuggestion: true,
      comparisonVerified: false
    });
    return alternatives;
  }

  // BISCUIT / COOKIE
  if (/\b(biscuit|cookie|oreo|parle|marie|digestive|glucose|good day|nutrichoice)\b/.test(text)) {
    alternatives.push({
      name: 'Britannia NutriChoice Digestive Biscuits',
      description: 'Specific biscuit-category suggestion; check the label to compare whole-grain content, sugar, and oil type.',
      link: buildProductRedirectLink('Britannia NutriChoice Digestive Biscuits'),
      isGeneralSuggestion: true,
      comparisonVerified: false
    });
    alternatives.push({
      name: "McVitie's Digestive High Fibre Wholewheat Biscuits",
      description: 'Specific biscuit-category suggestion; compare fiber, sugar, and saturated fat per 100 g on the pack.',
      link: buildProductRedirectLink("McVitie's Digestive High Fibre Wholewheat Biscuits"),
      isGeneralSuggestion: true,
      comparisonVerified: false
    });
    return alternatives;
  }

  // CHIPS / NAMKEEN / BHUJIA
  if (/\b(chip|crisp|lays|lay's|bhujia|namkeen|besan|moth dal|potato flakes|potato)\b/.test(text)) {
    alternatives.push({
      name: 'Too Yumm! Baked Multigrain Chips',
      description: 'Specific baked snack option; compare total fat, saturated fat, and sodium per 100 g on the package label.',
      link: buildProductRedirectLink('Too Yumm! Baked Multigrain Chips'),
      isGeneralSuggestion: true,
      comparisonVerified: false
    });
    alternatives.push({
      name: 'Farmley Roasted Makhana',
      description: 'Specific savoury snack option; check the nutrition panel for added salt and oil content.',
      link: buildProductRedirectLink('Farmley Roasted Makhana'),
      isGeneralSuggestion: true,
      comparisonVerified: false
    });
    return alternatives;
  }

  // CHOCOLATE
  if (/\b(chocolate|cocoa|cacao)\b/.test(text)) {
    alternatives.push({
      name: 'Amul Dark Chocolate',
      description: 'Specific chocolate suggestion; check the nutrition panel to compare sugar and saturated fat per 100 g.',
      link: buildProductRedirectLink('Amul Dark Chocolate'),
      isGeneralSuggestion: true,
      comparisonVerified: false
    });
    alternatives.push({
      name: 'Lindt Excellence Dark Cocoa Chocolate',
      description: 'Specific chocolate suggestion; compare cocoa solids, sugar, and saturated fat on the package label.',
      link: buildProductRedirectLink('Lindt Excellence Dark Cocoa Chocolate'),
      isGeneralSuggestion: true,
      comparisonVerified: false
    });
    return alternatives;
  }

  // BREAD
  if (/\b(bread|bun|pav|toast)\b/.test(text)) {
    alternatives.push({
      name: 'Britannia 100% Whole Wheat Bread',
      description: 'Specific bread suggestion; check the ingredients list for whole-wheat flour and compare sodium per 100 g.',
      link: buildProductRedirectLink('Britannia 100% Whole Wheat Bread'),
      isGeneralSuggestion: true,
      comparisonVerified: false
    });
    alternatives.push({
      name: 'Harvest Gold 100% Atta Whole Wheat Bread',
      description: 'Specific bread suggestion; check flour composition and sodium per 100 g on the label.',
      link: buildProductRedirectLink('Harvest Gold 100% Atta Whole Wheat Bread'),
      isGeneralSuggestion: true,
      comparisonVerified: false
    });
    return alternatives;
  }

  // NOODLES / PASTA
  if (/\b(noodle|noodles|maggi|pasta)\b/.test(text)) {
    alternatives.push({
      name: 'Patanjali Atta Noodles Classic',
      description: 'Specific noodle suggestion; compare sodium, oil type, and saturated fat per 100 g on the label.',
      link: buildProductRedirectLink('Patanjali Atta Noodles Classic'),
      isGeneralSuggestion: true,
      comparisonVerified: false
    });
    alternatives.push({
      name: 'Slurrp Farm Millet Noodles',
      description: 'Specific noodle suggestion; check labels to compare grain ingredients and seasoning sodium.',
      link: buildProductRedirectLink('Slurrp Farm Millet Noodles'),
      isGeneralSuggestion: true,
      comparisonVerified: false
    });
    return alternatives;
  }

  // BREAKFAST CEREAL / CORN FLAKES / OATS
  if (/\b(corn flakes|cornflakes|corn grits|cereal|oat|oats|muesli)\b/.test(text)) {
    alternatives.push({
      name: 'Quaker Rolled Oats',
      description: 'Specific breakfast-cereal suggestion; check the label to confirm single-grain ingredients and nutrient values.',
      link: buildProductRedirectLink('Quaker Rolled Oats'),
      isGeneralSuggestion: true,
      comparisonVerified: false
    });
    alternatives.push({
      name: "Bagrry's White Oats",
      description: 'Specific breakfast-cereal suggestion; compare added sugars and fiber per 100 g on the pack.',
      link: buildProductRedirectLink("Bagrry's White Oats"),
      isGeneralSuggestion: true,
      comparisonVerified: false
    });
    return alternatives;
  }

  // JUICE
  if (/\b(juice)\b/.test(text)) {
    alternatives.push({
      name: 'Raw Pressery Valencia Orange Juice',
      description: 'Specific juice suggestion; check the ingredients list and sugars per 100 ml on the pack.',
      link: buildProductRedirectLink('Raw Pressery Valencia Orange Juice'),
      isGeneralSuggestion: true,
      comparisonVerified: false
    });
    alternatives.push({
      name: 'B Natural Mixed Fruit Juice',
      description: 'Specific juice suggestion; compare fruit content and added sugars per 100 ml on the label.',
      link: buildProductRedirectLink('B Natural Mixed Fruit Juice'),
      isGeneralSuggestion: true,
      comparisonVerified: false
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
      : 'Sugar-containing ingredients are listed, though the numerical sugar quantity could not be established from the available data.';
    details.push(sugarNote);
  }
  if (harmfulIngredients && harmfulIngredients.some(h => h.includes('sodium'))) {
    const sodiumNote = nutrition && typeof nutrition.sodium === 'number'
      ? `Sodium is ${nutrition.sodium}mg (${nutrition.basisLabel || 'per 100g'}), which contributes toward daily salt intake and blood pressure load.`
      : 'Salt or sodium-containing ingredients are listed, though the numerical sodium quantity could not be established from the available data.';
    details.push(sodiumNote);
  }
  if (harmfulIngredients && harmfulIngredients.some(h => h.includes('palm'))) {
    details.push('Palm oil / palmolein is listed in the ingredients and contributes saturated fat.');
  }
  if (harmfulIngredients && harmfulIngredients.some(h => h.includes('saturated fat'))) {
    const satNote = nutrition && typeof nutrition.saturatedFat === 'number'
      ? `Saturated fat is ${nutrition.saturatedFat}g (${nutrition.basisLabel || 'per 100g'}), which is worth moderating for cardiovascular and lipid balance.`
      : 'Saturated fat sources are listed, though the exact saturated fat amount is unavailable.';
    details.push(satNote);
  }
  if (harmfulIngredients && harmfulIngredients.includes('artificial colors')) {
    details.push('Food colouring additives are listed in the ingredients.');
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
  const nutrition = productInfo.nutrition || null;

  const formatConcern = (item) => {
    if (item === 'high sugar' && typeof nutrition?.sugar !== 'number') {
      return 'listed sugar ingredients (quantity unavailable)';
    }
    if (item === 'high sodium' && typeof nutrition?.sodium !== 'number') {
      return 'listed salt/sodium ingredients (quantity unavailable)';
    }
    return item;
  };

  const formattedConcerns = harmful.map(formatConcern);

  if (score >= 7) {
    return `${label} earns a solid ${score}/10 based on the available ingredient and nutrition data, making it a reasonable option for regular consumption.`;
  } else if (score >= 4) {
    const concern = formattedConcerns.length > 0
      ? `mainly due to ${formattedConcerns.join(', ')}`
      : 'with limited overall nutritional density';
    return `${label} scores ${score}/10 (${concern}). It fits best as an occasional choice alongside less processed whole foods.`;
  } else {
    const concern = formattedConcerns.length > 0
      ? `driven primarily by ${formattedConcerns.join(', ')}`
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
  validateAlternativeEntry,
  sanitizeAlternativeReason,
  buildStructuredFacts,
  getConfiguredModels,
  getAlternativeFromProductType
};