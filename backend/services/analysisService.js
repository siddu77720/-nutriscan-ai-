// backend/services/analysisService.js - REPRODUCIBLE SCORING & CONSISTENT WARNINGS

class AnalysisService {
  /**
   * Analyze ingredients + optional normalized nutrition data.
   * Formula: S = clamp(5.5 - sum(P) + sum(B), 1.0, 10.0)
   * Note: Rule-based heuristic for informational use only; not clinically validated.
   */
  analyzeIngredients(extractedText, healthConditions = [], nutritionData = null, productMeta = {}) {
    const safeText = typeof extractedText === 'string' ? extractedText.trim() : '';
    const hasUsableNutrition = Boolean(
      nutritionData &&
      typeof nutritionData === 'object' &&
      ['calories', 'sugar', 'sodium', 'fat', 'saturatedFat', 'protein', 'fiber'].some(
        k => typeof nutritionData[k] === 'number' && Number.isFinite(nutritionData[k])
      )
    );

    if ((!safeText || safeText.length < 20) && !hasUsableNutrition) {
      return {
        success: false,
        error: '❌ Could not detect ingredients. Please upload a CLEAR image of the INGREDIENTS LIST. Make sure the text is readable and well-lit.',
        score: null,
        rating: null,
        ratingColor: null,
        harmfulIngredients: [],
        goodIngredients: [],
        warnings: []
      };
    }

    const ingredients = this.parseIngredients(safeText);

    if ((!ingredients || ingredients.length === 0) && !hasUsableNutrition) {
      return {
        success: false,
        error: '❌ No ingredients detected. Please take a photo of the INGREDIENTS LIST (not the front of package). Ensure text is clearly visible.',
        score: null,
        rating: null,
        ratingColor: null,
        harmfulIngredients: [],
        goodIngredients: [],
        warnings: []
      };
    }

    const normalizedNutrition = this.resolveNumericNutrition(safeText, nutritionData);
    const isBeverage = this.isBeverageProduct(nutritionData, safeText, productMeta);

    const baseScore = 5.5;
    let score = baseScore;
    const harmfulFound = [];
    const goodFound = [];
    const penalties = [];
    const bonuses = [];

    const addPenalty = (category, reason, source, points) => {
      harmfulFound.push(category);
      penalties.push({ category, reason, source, points });
      score -= points;
    };

    const addBonus = (category, reason, source, points) => {
      goodFound.push(category);
      bonuses.push({ category, reason, source, points });
      score += points;
    };

    // ==================== EXPLICIT KEYWORD CATEGORIES (NON-OVERLAPPING) ====================
    const harmfulKeywords = {
      'high sugar': {
        keywords: ['sugar', 'sucrose', 'glucose', 'fructose', 'corn syrup', 'high fructose corn syrup', 'invert sugar', 'glucose-fructose syrup', 'honey', 'molasses', 'dextrose', 'maltose'],
        penalty: 2.0,
        skipWhenNumeric: 'sugar'
      },
      'high sodium': {
        keywords: ['salt', 'iodised salt', 'iodized salt', 'black salt', 'sea salt', 'sodium chloride', 'sodium'],
        penalty: 1.8,
        skipWhenNumeric: 'sodium'
      },
      'palm oil': {
        keywords: ['palm oil', 'palmolein', 'palmolein oil', 'refined palm oil', 'refined palmolein oil'],
        penalty: 1.5
      },
      'artificial colors': {
        keywords: ['red 40', 'yellow 5', 'blue 1', 'artificial color', 'artificial colour', 'fd&c', 'yellow 6', 'red 3', '150d'],
        penalty: 1.5
      },
      'preservatives': {
        keywords: ['benzoate', 'sodium benzoate', 'sorbate', 'potassium sorbate', 'nitrate', 'sodium nitrate', 'sulfite', 'bht', 'bha', 'ins 320', 'e320', '223', 'ins 223'],
        penalty: 1.2
      },
      'additives': {
        keywords: ['monosodium glutamate', 'msg', 'aspartame', 'saccharin', 'sucralose', 'acesulfame', 'flavour enhancers', 'flavor enhancers', 'ins 627', 'ins 631'],
        penalty: 1.2
      },
      'trans fat': {
        keywords: ['trans fat', 'hydrogenated oil', 'partially hydrogenated', 'hydrogenated vegetable oil'],
        penalty: 2.5
      },
      'refined flour': {
        keywords: ['maida', 'refined wheat', 'refined wheat flour', 'white flour', 'all-purpose flour', 'enriched flour'],
        penalty: 0.8
      }
    };

    const goodKeywords = {
      'fiber': {
        keywords: ['fiber', 'fibre', 'dietary fiber', 'dietary fibre', 'bran', 'psyllium'],
        bonus: 1.5,
        skipWhenNumeric: 'fiber'
      },
      'protein': {
        keywords: ['protein', 'whey', 'soy protein', 'pea protein', 'plant protein', 'casein'],
        bonus: 1.5,
        skipWhenNumeric: 'protein'
      },
      'whole grains': {
        keywords: ['whole wheat', 'whole grain', 'whole-grain', 'brown rice', 'quinoa', 'oats', 'oat', 'rolled oats', 'millet', 'ragi'],
        bonus: 1.5
      },
      'natural ingredients': {
        keywords: ['organic', 'real fruit', 'real vegetable', '100% natural', 'no preservatives'],
        bonus: 1.0
      },
      'nuts & seeds': {
        keywords: ['almond', 'almonds', 'walnut', 'walnuts', 'cashew', 'cashews', 'pistachio', 'pistachios', 'peanut', 'peanuts', 'sunflower seed', 'sunflower seeds', 'pumpkin seed', 'pumpkin seeds', 'chia', 'flax', 'flaxseed'],
        bonus: 1.2
      },
      'probiotics': {
        keywords: ['probiotic', 'probiotics', 'live cultures', 'fermented', 'curd', 'yogurt culture'],
        bonus: 1.0
      }
    };

    // ============ APPLY INGREDIENT PENALTIES (SKIP IF NUMERIC RULE GOVERNS NUTRIENT) ============
    for (const [category, data] of Object.entries(harmfulKeywords)) {
      if (data.skipWhenNumeric && normalizedNutrition[data.skipWhenNumeric] !== null) {
        continue;
      }
      const matchedKeyword = data.keywords.find(keyword => this.containsIngredient(ingredients, keyword));
      if (matchedKeyword) {
        addPenalty(category, `Ingredient match: ${matchedKeyword}`, 'ingredient', data.penalty);
      }
    }

    // ============ APPLY INGREDIENT BONUSES (SKIP IF NUMERIC RULE GOVERNS NUTRIENT) ============
    for (const [category, data] of Object.entries(goodKeywords)) {
      if (data.skipWhenNumeric && normalizedNutrition[data.skipWhenNumeric] !== null) {
        continue;
      }
      const matchedKeyword = data.keywords.find(keyword => this.containsIngredient(ingredients, keyword));
      if (matchedKeyword) {
        addBonus(category, `Ingredient match: ${matchedKeyword}`, 'ingredient', data.bonus);
      }
    }

    // ============ NUMERIC THRESHOLD CHECKS (PER 100g / 100ml ONLY) ============
    const hasAddedSugarIngredient = harmfulKeywords['high sugar'].keywords.some(k =>
      this.containsIngredient(ingredients, k)
    );

    const sugarValue = normalizedNutrition.sugar;
    if (sugarValue !== null) {
      // For beverages, apply exact 0.5x liquid sugar scaling (EU Reg (EC) No 1924/2006: 2.5g/100ml vs 5g/100g)
      const factor = isBeverage ? 0.5 : 1.0;
      const veryHighT = 30 * factor;
      const highT = 20 * factor;
      const modT = 12 * factor;
      const lowT = 5 * factor;
      const unitBasis = isBeverage ? '100ml' : '100g/ml';

      if (sugarValue > veryHighT) {
        addPenalty(`very high sugar content (${sugarValue}g)`, `Sugar ${sugarValue}g > ${veryHighT}g per ${unitBasis}`, 'numeric', 2.5);
      } else if (sugarValue > highT) {
        addPenalty(`high sugar content (${sugarValue}g)`, `Sugar ${sugarValue}g > ${highT}g per ${unitBasis}`, 'numeric', 1.8);
      } else if (sugarValue > modT) {
        addPenalty(`moderate sugar content (${sugarValue}g)`, `Sugar ${sugarValue}g > ${modT}g per ${unitBasis}`, 'numeric', 1.0);
      } else if (sugarValue <= lowT && !hasAddedSugarIngredient) {
        addBonus('low sugar', `Sugar ${sugarValue}g <= ${lowT}g per ${unitBasis}`, 'numeric', 0.8);
      }
      // Values between lowT and modT (or <= lowT with added sugar present): explicitly neutral (0 points)
    }

    const sodiumMg = normalizedNutrition.sodium;
    if (sodiumMg !== null) {
      if (sodiumMg > 1000) {
        addPenalty(`very high sodium (${sodiumMg}mg)`, `Sodium ${sodiumMg}mg > 1000mg per 100g/ml`, 'numeric', 2.5);
      } else if (sodiumMg > 600) {
        addPenalty(`high sodium (${sodiumMg}mg)`, `Sodium ${sodiumMg}mg > 600mg per 100g/ml`, 'numeric', 1.8);
      } else if (sodiumMg > 400) {
        addPenalty(`moderate sodium (${sodiumMg}mg)`, `Sodium ${sodiumMg}mg > 400mg per 100g/ml`, 'numeric', 1.0);
      } else if (sodiumMg <= 100) {
        addBonus('low sodium', `Sodium ${sodiumMg}mg <= 100mg per 100g/ml`, 'numeric', 0.8);
      }
      // 100 < sodiumMg <= 400: explicitly neutral (0 points)
    }

    // Separate saturated fat vs total fat: prefer saturatedFat if available, never mix them
    const satFatValue = normalizedNutrition.saturatedFat;
    const totalFatValue = normalizedNutrition.fat;
    if (satFatValue !== null) {
      if (satFatValue > 10) {
        addPenalty(`high saturated fat (${satFatValue}g)`, `Saturated fat ${satFatValue}g > 10g per 100g/ml`, 'numeric', 1.5);
      } else if (satFatValue > 5) {
        addPenalty(`moderate saturated fat (${satFatValue}g)`, `Saturated fat ${satFatValue}g > 5g per 100g/ml`, 'numeric', 0.8);
      }
    } else if (totalFatValue !== null) {
      if (totalFatValue > 25) {
        addPenalty(`high fat content (${totalFatValue}g)`, `Total fat ${totalFatValue}g > 25g per 100g/ml`, 'numeric', 1.5);
      } else if (totalFatValue > 15) {
        addPenalty(`moderate fat content (${totalFatValue}g)`, `Total fat ${totalFatValue}g > 15g per 100g/ml`, 'numeric', 0.8);
      }
    }

    const proteinValue = normalizedNutrition.protein;
    if (proteinValue !== null && proteinValue > 10) {
      addBonus('high protein', `Protein ${proteinValue}g > 10g per 100g/ml`, 'numeric', 1.0);
    }

    const fiberValue = normalizedNutrition.fiber;
    if (fiberValue !== null && fiberValue > 5) {
      addBonus('high fiber', `Fiber ${fiberValue}g > 5g per 100g/ml`, 'numeric', 1.0);
    }

    const rawScore = Math.round(score * 100) / 100;
    score = Math.max(1.0, Math.min(10.0, Math.round(score * 10) / 10));

    let rating = '';
    let ratingColor = '';
    if (score >= 7.0) {
      rating = 'Healthy';
      ratingColor = 'green';
    } else if (score >= 4.0) {
      rating = 'Moderate';
      ratingColor = 'orange';
    } else {
      rating = 'Unhealthy';
      ratingColor = 'red';
    }

    const warnings = this.generateWarnings(ingredients, safeText, healthConditions, normalizedNutrition);
    const uniqueHarmful = [...new Set(harmfulFound)];
    const uniqueGood = [...new Set(goodFound)];

    const totalPenalties = Math.round(penalties.reduce((sum, p) => sum + p.points, 0) * 100) / 100;
    const totalBonuses = Math.round(bonuses.reduce((sum, b) => sum + b.points, 0) * 100) / 100;

    return {
      success: true,
      score,
      rating,
      ratingColor,
      harmfulIngredients: uniqueHarmful,
      goodIngredients: uniqueGood,
      warnings,
      ingredientsList: ingredients.slice(0, 20),
      rawText: safeText.substring(0, 500),
      scoreBreakdown: {
        baseScore,
        penalties,
        bonuses,
        totalPenalties,
        totalBonuses,
        rawScore,
        finalScore: score,
        basis: normalizedNutrition.basis,
        productType: isBeverage ? 'beverage' : 'solid',
        sugarThresholdBasis: isBeverage ? 'liquid_0.5x_eu_1924_2006 (<=2.5/6/10/15g)' : 'solid_standard (<=5/12/20/30g)',
        formula: 'S = clamp(5.5 - sum(P) + sum(B), 1.0, 10.0)'
      }
    };
  }

  // ============================================================
  // HELPER METHODS
  // ============================================================

  /**
   * Resolve numeric per-100g/ml nutrients from structured nutritionData (preferred)
   * or explicit percentage/mg patterns in text. Never mixes per-serving values into per-100g thresholds.
   */
  isBeverageProduct(nutritionData = null, text = '', productMeta = {}) {
    if (nutritionData && nutritionData.basis === 'per_100ml') return true;
    const combinedMeta = `${productMeta.categories || ''} ${productMeta.name || ''} ${productMeta.servingSize || ''} ${nutritionData?.servingSize || ''}`.toLowerCase();
    const hasLiquidServing = /\b\d+\s*(ml|l|litre|liter)\b/i.test(`${productMeta.servingSize || ''} ${nutritionData?.servingSize || ''}`);
    const hasBeverageTerm = /\b(beverage|beverages|soda|sodas|cola|colas|carbonated|soft drink|juice|milk|toned milk|drink|drinks)\b/i.test(combinedMeta) ||
      /\b(carbonated water|toned milk|pasteurised.*milk)\b/i.test(text || '');
    return hasBeverageTerm && (hasLiquidServing || nutritionData?.basis === 'per_100ml' || /\b(carbonated water|toned milk)\b/i.test(text || ''));
  }

  resolveNumericNutrition(text, nutritionData = null) {
    const empty = {
      calories: null,
      sugar: null,
      sodium: null,
      fat: null,
      saturatedFat: null,
      protein: null,
      fiber: null,
      basis: 'unknown'
    };

    const isPer100 = nutritionData && (nutritionData.basis === 'per_100g' || nutritionData.basis === 'per_100ml');
    if (nutritionData && isPer100) {
      const toNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
      return {
        calories: toNum(nutritionData.calories),
        sugar: toNum(nutritionData.sugar),
        sodium: toNum(nutritionData.sodium),
        fat: toNum(nutritionData.fat),
        saturatedFat: toNum(nutritionData.saturatedFat),
        protein: toNum(nutritionData.protein),
        fiber: toNum(nutritionData.fiber),
        basis: nutritionData.basis
      };
    }

    // If nutritionData is explicitly per_serving without 100g basis, do not apply per-100g thresholds directly
    if (nutritionData && nutritionData.basis === 'per_serving') {
      return { ...empty, basis: 'per_serving' };
    }

    return {
      calories: null,
      sugar: this.extractPercentage(text, ['added sugar', 'sugars', 'sugar']),
      sodium: this.extractSodium(text),
      fat: this.extractPercentage(text, ['total fat', 'fat'], ['saturated fat', 'trans fat']),
      saturatedFat: this.extractPercentage(text, ['saturated fat']),
      protein: this.extractPercentage(text, ['protein']),
      fiber: this.extractPercentage(text, ['fiber', 'fibre']),
      basis: 'text_extracted'
    };
  }

  parseIngredients(text) {
    if (!text) return [];
    const lowerText = text.toLowerCase();
    let ingredients = lowerText.split(/[,\n;]/);
    ingredients = ingredients
      .map(ing => ing.trim())
      .filter(ing => ing.length > 0 && ing.length < 150)
      .filter(ing => !ing.match(/^\d+(?:\.\d+)?$/));
    return ingredients;
  }

  escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  containsIngredient(ingredients, keyword) {
    if (!ingredients || ingredients.length === 0 || !keyword) return false;
    const keywordLower = keyword.toLowerCase().trim();
    const pattern = new RegExp(`(?:^|[^a-z0-9])${this.escapeRegex(keywordLower)}(?:$|[^a-z0-9])`, 'i');

    const isSugarNegated = (ing) => /\b(no added sugar|no sugar|sugar[- ]?free|zero sugar|unsweetened)\b/i.test(ing);
    const isSaltNegated = (ing) => /\b(unsalted|no added salt|salt[- ]?free)\b/i.test(ing);

    return ingredients.some(ing => {
      if (keywordLower === 'sugar' && isSugarNegated(ing)) return false;
      if (keywordLower === 'salt' && isSaltNegated(ing)) return false;
      return pattern.test(ing);
    });
  }

  extractPercentage(text, keywords, excludePhrases = []) {
    if (!text) return null;
    for (const keyword of keywords) {
      const escaped = this.escapeRegex(keyword);
      const regex = new RegExp(`(?:^|[^a-z0-9])${escaped}\\s*(?:content)?\\s*(?:is|:)?\\s*\\(?\\s*(\\d+(?:\\.\\d+)?)\\s*%\\s*\\)?`, 'i');
      const match = text.match(regex);
      if (match) {
        const snippetStart = Math.max(0, match.index - 15);
        const snippet = text.slice(snippetStart, match.index + match[0].length).toLowerCase();
        const excluded = excludePhrases.some(ex => snippet.includes(ex.toLowerCase()));
        if (!excluded) {
          return parseFloat(match[1]);
        }
      }
    }
    return null;
  }

  extractSodium(text) {
    if (!text) return null;
    const sodiumMgMatch = text.match(/(?:^|[^a-z0-9])sodium[\s:]+(\d+(?:\.\d+)?)\s*mg\b/i);
    if (sodiumMgMatch) {
      return parseFloat(sodiumMgMatch[1]);
    }
    const sodiumGMatch = text.match(/(?:^|[^a-z0-9])sodium[\s:]+(\d+(?:\.\d+)?)\s*g\b/i);
    if (sodiumGMatch) {
      return Math.round(parseFloat(sodiumGMatch[1]) * 1000 * 10) / 10;
    }
    const saltGMatch = text.match(/(?:^|[^a-z0-9])salt[\s:]+(\d+(?:\.\d+)?)\s*g\b/i);
    if (saltGMatch) {
      return Math.round((parseFloat(saltGMatch[1]) / 2.5) * 1000 * 10) / 10;
    }
    return null;
  }

  // ============================================================
  // CONDITION-SPECIFIC EVALUATORS (TESTABLE & CONSISTENT)
  // ============================================================

  evaluateDiabetesWarning(ingredients, nutrition) {
    const hasAddedSugar =
      this.containsIngredient(ingredients, 'sugar') ||
      this.containsIngredient(ingredients, 'sucrose') ||
      this.containsIngredient(ingredients, 'glucose') ||
      this.containsIngredient(ingredients, 'fructose') ||
      this.containsIngredient(ingredients, 'invert sugar') ||
      this.containsIngredient(ingredients, 'corn syrup');

    const numericSugar = nutrition.sugar;
    // Never claim "high sugar" if verified numeric sugar is <= 5g/100g
    if (numericSugar !== null) {
      if (numericSugar > 10) {
        return {
          condition: 'Diabetes',
          warning: `Sugar is ${numericSugar}g per 100g/ml, which can raise blood glucose levels. Consider lower-sugar options.`
        };
      }
      return null;
    }

    if (hasAddedSugar) {
      return {
        condition: 'Diabetes',
        warning: 'Contains added sugar ingredients (numeric amount not available), which may affect blood glucose levels.'
      };
    }
    return null;
  }

  evaluateHighBpWarning(ingredients, nutrition) {
    const hasSodiumSource =
      this.containsIngredient(ingredients, 'sodium') ||
      this.containsIngredient(ingredients, 'salt') ||
      this.containsIngredient(ingredients, 'iodised salt') ||
      this.containsIngredient(ingredients, 'iodized salt');

    const numericSodium = nutrition.sodium;
    if (numericSodium !== null) {
      if (numericSodium > 400) {
        return {
          condition: 'High Blood Pressure',
          warning: `Sodium is ${numericSodium}mg per 100g/ml, which is elevated for sodium-sensitive diets. Look for lower-sodium options.`
        };
      }
      return null;
    }

    if (hasSodiumSource) {
      return {
        condition: 'High Blood Pressure',
        warning: 'Contains salt or sodium ingredients (exact sodium mg unavailable), so check portion sizes if monitoring blood pressure.'
      };
    }
    return null;
  }

  evaluateCholesterolWarning(ingredients, nutrition) {
    const hasSaturatedOrTransSource =
      this.containsIngredient(ingredients, 'palm oil') ||
      this.containsIngredient(ingredients, 'palmolein') ||
      this.containsIngredient(ingredients, 'saturated fat') ||
      this.containsIngredient(ingredients, 'trans fat') ||
      this.containsIngredient(ingredients, 'hydrogenated oil') ||
      this.containsIngredient(ingredients, 'partially hydrogenated');

    const satFat = nutrition.saturatedFat;
    if (satFat !== null) {
      if (satFat > 5) {
        return {
          condition: 'High Cholesterol',
          warning: `Saturated fat is ${satFat}g per 100g/ml, which may affect LDL cholesterol when consumed frequently.`
        };
      }
      if (this.containsIngredient(ingredients, 'trans fat') || this.containsIngredient(ingredients, 'partially hydrogenated')) {
        return {
          condition: 'High Cholesterol',
          warning: 'Contains hydrogenated oil / trans fat ingredients, which are linked to adverse cholesterol profiles.'
        };
      }
      return null;
    }

    if (hasSaturatedOrTransSource) {
      return {
        condition: 'High Cholesterol',
        warning: 'Contains palm oil or hydrogenated fat ingredients (exact saturated fat grams unavailable). Consider products with unsaturated fats.'
      };
    }
    return null;
  }

  evaluateWeightLossWarning(ingredients, nutrition) {
    const reasons = [];
    const numericSugar = nutrition.sugar;
    const hasSugarKeyword =
      this.containsIngredient(ingredients, 'sugar') ||
      this.containsIngredient(ingredients, 'invert sugar') ||
      this.containsIngredient(ingredients, 'corn syrup');
    const hasRefinedFlour =
      this.containsIngredient(ingredients, 'maida') ||
      this.containsIngredient(ingredients, 'refined wheat') ||
      this.containsIngredient(ingredients, 'white flour');

    if (numericSugar !== null) {
      if (numericSugar > 15) {
        reasons.push(`elevated sugar (${numericSugar}g per 100g/ml)`);
      }
    } else if (hasSugarKeyword) {
      reasons.push('added sugars');
    }

    if (nutrition.calories !== null && nutrition.calories > 400) {
      reasons.push(`high energy density (${nutrition.calories} kcal per 100g/ml)`);
    }

    if (hasRefinedFlour) {
      reasons.push('refined flour (maida)');
    }

    if (reasons.length === 0) return null;

    return {
      condition: 'Weight Management',
      warning: `Contains ${reasons.join(', ')}, which can make calorie and satiety management harder. Whole-grain, lower-sugar options may fit better.`
    };
  }

  evaluateHeartWarning(ingredients, nutrition) {
    const highSodium =
      nutrition.sodium !== null
        ? nutrition.sodium > 400
        : (this.containsIngredient(ingredients, 'salt') || this.containsIngredient(ingredients, 'sodium'));
    const highSatOrTransFat =
      nutrition.saturatedFat !== null
        ? nutrition.saturatedFat > 5
        : (this.containsIngredient(ingredients, 'palm oil') ||
           this.containsIngredient(ingredients, 'palmolein') ||
           this.containsIngredient(ingredients, 'trans fat') ||
           this.containsIngredient(ingredients, 'hydrogenated oil'));

    if (!highSodium && !highSatOrTransFat) return null;

    const triggers = [];
    if (highSodium) {
      triggers.push(nutrition.sodium !== null ? `elevated sodium (${nutrition.sodium}mg)` : 'added salt/sodium');
    }
    if (highSatOrTransFat) {
      triggers.push(nutrition.saturatedFat !== null ? `elevated saturated fat (${nutrition.saturatedFat}g)` : 'palm/hydrogenated oils');
    }

    return {
      condition: 'Heart Health',
      warning: `Contains ${triggers.join(' and ')}, which are worth moderating for cardiovascular health. Informational guidance only, not medical advice.`
    };
  }

  generateWarnings(ingredients, text, healthConditions, nutritionData = null) {
    const warnings = [];

    if (!Array.isArray(healthConditions) || healthConditions.length === 0) {
      return warnings;
    }

    const normalizedConditions = healthConditions
      .map(c => (typeof c === 'string' ? c.toLowerCase().trim() : ''))
      .filter(Boolean);

    const nutrition = nutritionData || this.resolveNumericNutrition(text, null);

    // Evaluate all selected conditions independently
    if (normalizedConditions.includes('diabetes')) {
      const w = this.evaluateDiabetesWarning(ingredients, nutrition);
      if (w) warnings.push(w);
    }

    if (normalizedConditions.includes('high bp') || normalizedConditions.includes('high blood pressure')) {
      const w = this.evaluateHighBpWarning(ingredients, nutrition);
      if (w) warnings.push(w);
    }

    if (normalizedConditions.includes('cholesterol') || normalizedConditions.includes('high cholesterol')) {
      const w = this.evaluateCholesterolWarning(ingredients, nutrition);
      if (w) warnings.push(w);
    }

    if (normalizedConditions.includes('weight loss') || normalizedConditions.includes('weight management')) {
      const w = this.evaluateWeightLossWarning(ingredients, nutrition);
      if (w) warnings.push(w);
    }

    if (normalizedConditions.includes('heart problems') || normalizedConditions.includes('heart health')) {
      const w = this.evaluateHeartWarning(ingredients, nutrition);
      if (w) warnings.push(w);
    }

    return warnings;
  }
  
  getAlternatives(harmfulIngredients) {
    const alternatives = {
      'high sugar': 'Choose products with no added sugars or natural sweeteners like stevia',
      'high sodium': 'Look for low-sodium or no-salt-added versions',
      'palm oil': 'Look for products using olive oil, coconut oil, or no oil',
      'artificial colors': 'Choose naturally colored products using beetroot, turmeric, or spirulina',
      'preservatives': 'Opt for fresh or frozen alternatives without preservatives',
      'additives': 'Choose whole food options with minimal processing',
      'trans fat': 'Choose products with zero trans fats, look for "no hydrogenated oil"',
      'refined flour': 'Choose whole wheat or multigrain alternatives'
    };
    
    const suggestions = [];
    for (const harmful of harmfulIngredients) {
      if (alternatives[harmful]) {
        suggestions.push(alternatives[harmful]);
      }
    }
    
    return suggestions.length > 0 ? suggestions : ['Choose whole, minimally processed foods for better nutrition'];
  }
}

module.exports = new AnalysisService();