// backend/services/ocrService.js - SAFE CONTEXTUAL OCR NORMALIZATION & SEPARATE EXTRACTION
const axios = require('axios');
const FormData = require('form-data');

class OCRService {
  async callOcrSpaceApi(imageBuffer, mimeType, options = {}) {
    const ext = (mimeType && mimeType.split('/')[1]) || 'jpg';
    const formData = new FormData();
    formData.append('apikey', process.env.OCR_SPACE_API_KEY);
    formData.append('file', imageBuffer, {
      filename: `label.${ext}`,
      contentType: mimeType || 'image/jpeg'
    });
    formData.append('language', 'eng');
    formData.append('isOverlayRequired', 'false');
    formData.append('scale', 'true');
    formData.append('detectOrientation', 'true');
    formData.append('OCREngine', String(options.engine || '2'));
    if (options.isTable !== false) {
      formData.append('isTable', 'true');
    }

    const response = await axios.post('https://api.ocr.space/parse/image', formData, {
      headers: {
        ...formData.getHeaders()
      },
      timeout: options.timeoutMs || 18000
    });
    return response.data;
  }

  /**
   * Extract ingredients and nutrition text from an uploaded label image via OCR.space.
   * Preserves raw OCR text, never uses global O->0 / l->1 substitutions,
   * never fabricates nutrient values or confidence scores, and never substitutes barcode data.
   */
  async extractIngredientsFromImage(imageBuffer, mimeType = 'image/jpeg') {
    const failResponse = (errorMsg) => ({
      success: false,
      error: errorMsg,
      extractedText: '',
      rawText: '',
      ingredientsText: '',
      extractedNutrition: null,
      confidence: null,
      confidenceSource: 'not_available',
      source: 'ocr.space'
    });

    try {
      console.log('🔄 Starting OCR with OCR.space API...');

      if (!imageBuffer || imageBuffer.length < 100) {
        return failResponse('❌ Image not clear or empty. Please upload a clearer image.');
      }

      if (imageBuffer.length > 1024 * 1024) {
        return failResponse('❌ Image file exceeds the 1 MB OCR API limit. Please crop closer to the ingredients/nutrition label or use a smaller photo.');
      }

      if (!process.env.OCR_SPACE_API_KEY) {
        console.error('❌ OCR_SPACE_API_KEY not set in environment variables');
        return failResponse('❌ OCR service not configured. Please contact support.');
      }

      // Try Engine 2 first (stronger on food wrappers & angled text), then fall back to Engine 1 if needed
      const attempts = [
        { engine: '2', isTable: true, timeoutMs: 16000 },
        { engine: '1', isTable: true, timeoutMs: 14000 }
      ];

      let lastProviderError = null;

      for (const attempt of attempts) {
        try {
          const result = await this.callOcrSpaceApi(imageBuffer, mimeType, attempt);

          if (result && result.IsErroredOnProcessing) {
            const msg = Array.isArray(result.ErrorMessage)
              ? result.ErrorMessage.join('; ')
              : (result.ErrorMessage || 'OCR processing error');
            console.error(`❌ OCR.space Engine ${attempt.engine} error:`, msg);
            lastProviderError = msg;
            if (/exceeds.*1024|file size/i.test(msg)) {
              return failResponse('❌ Image file exceeds the 1 MB OCR limit. Please crop closer or choose a smaller image.');
            }
            continue;
          }

          if (
            result &&
            (result.OCRExitCode === 1 || result.OCRExitCode === 2) &&
            Array.isArray(result.ParsedResults) &&
            result.ParsedResults.length > 0
          ) {
            const parsed = result.ParsedResults[0];
            const rawText = typeof parsed.ParsedText === 'string' ? parsed.ParsedText : '';
            const providerConfidence =
              typeof parsed.MeanConfidence === 'number'
                ? parsed.MeanConfidence
                : (typeof parsed.Confidence === 'number' ? parsed.Confidence : null);

            console.log(`📝 Engine ${attempt.engine} raw OCR text length: ${rawText.length} chars (exit=${result.OCRExitCode})`);

            const processed = this.processOcrText(rawText, providerConfidence);
            if (processed.success) {
              return processed;
            }
          }
        } catch (attemptErr) {
          console.warn(`⚠️ OCR Engine ${attempt.engine} attempt failed:`, attemptErr.message);
          if (attemptErr.response?.status === 403 || attemptErr.response?.status === 401) {
            throw attemptErr;
          }
          lastProviderError = attemptErr.message;
        }
      }

      console.log('❌ OCR failed - no valid ingredients or nutrition detected');
      if (lastProviderError && /timeout/i.test(lastProviderError)) {
        return failResponse('❌ OCR service timed out on this photo. Please crop closely around the nutrition & ingredients panel and try again.');
      }
      return failResponse('❌ Could not detect readable ingredients or nutrition facts. Please upload a CLEAR, well-lit, cropped photo of the INGREDIENTS & NUTRITION label.');
    } catch (error) {
      console.error('❌ OCR Error:', error.message);

      if (error.response?.status === 403 || error.response?.status === 401) {
        return failResponse('❌ Invalid OCR API key. Please check your configuration.');
      }

      return failResponse('❌ OCR service error. Please try again with a clearer image.');
    }
  }

  /**
   * Process raw OCR text into normalized text, separated ingredients section, and extracted nutrition.
   * Never treats an unheaded nutrition facts table as an ingredients list, and never combines values
   * across different reference bases.
   */
  processOcrText(rawText, providerConfidence = null) {
    const emptyBase = {
      extractedText: '',
      rawText: rawText || '',
      ingredientsText: '',
      ingredientsFound: false,
      ingredientsUncertain: true,
      ingredientExtractionMethod: 'not_found',
      extractedNutrition: null,
      confidence: providerConfidence,
      confidenceSource: providerConfidence !== null ? 'ocr.space' : 'not_provided_by_provider',
      source: 'ocr.space'
    };

    if (!rawText || typeof rawText !== 'string' || rawText.trim().length <= 20) {
      return { success: false, ...emptyBase };
    }

    const normalizedText = this.normalizeOcrText(rawText);
    const ingredientResult = this.extractIngredientsSection(normalizedText, true);
    const extractedNutrition = this.extractNutritionFromOcr(normalizedText);

    const hasUsableNutrition = Boolean(
      extractedNutrition &&
      (['calories', 'sugar', 'sodium', 'fat', 'saturatedFat', 'protein', 'fiber'].some(
        k => typeof extractedNutrition[k] === 'number' && Number.isFinite(extractedNutrition[k])
      ) ||
      (extractedNutrition.servingNutrition &&
        ['calories', 'sugar', 'sodium', 'fat', 'saturatedFat', 'protein', 'fiber'].some(
          k => typeof extractedNutrition.servingNutrition[k] === 'number' && Number.isFinite(extractedNutrition.servingNutrition[k])
        )))
    );

    const hasIngredients = ingredientResult.ingredientsFound && this.looksLikeIngredients(ingredientResult.ingredientsText);

    if (!hasIngredients && !hasUsableNutrition) {
      return {
        success: false,
        ...emptyBase,
        extractedText: normalizedText,
        ingredientsText: '',
        extractedNutrition
      };
    }

    if (!hasIngredients && hasUsableNutrition) {
      // Nutrition table was readable, but no reliable ingredient list could be isolated
      const nutrientKeys = ['calories', 'sugar', 'sodium', 'fat', 'saturatedFat', 'protein', 'fiber', 'carbohydrates'];
      const missingFields = nutrientKeys.filter(k => extractedNutrition[k] === null);

      return {
        success: true,
        extractedText: normalizedText,
        rawText,
        ingredientsText: '',
        ingredientsFound: false,
        ingredientsUncertain: true,
        ingredientExtractionMethod: ingredientResult.extractionMethod,
        extractedNutrition,
        missingFields,
        confidence: providerConfidence,
        confidenceSource: providerConfidence !== null ? 'ocr.space' : 'not_provided_by_provider',
        source: 'ocr.space'
      };
    }

    const nutrientKeys = ['calories', 'sugar', 'sodium', 'fat', 'saturatedFat', 'protein', 'fiber', 'carbohydrates'];
    const missingFields = nutrientKeys.filter(k => extractedNutrition[k] === null);

    return {
      success: true,
      extractedText: normalizedText,
      rawText,
      ingredientsText: ingredientResult.ingredientsText,
      ingredientsFound: true,
      ingredientsUncertain: ingredientResult.ingredientsUncertain,
      ingredientExtractionMethod: ingredientResult.extractionMethod,
      extractedNutrition,
      missingFields,
      confidence: providerConfidence,
      confidenceSource: providerConfidence !== null ? 'ocr.space' : 'not_provided_by_provider',
      source: 'ocr.space'
    };
  }

  /**
   * Normalize OCR text without corrupting normal words:
   * - Preserves line structure for nutrition tables
   * - Applies O->0 and l/I->1 ONLY inside numeric-unit tokens (e.g., "1Og" -> "10g", "l20 mg" -> "120 mg")
   */
  normalizeOcrText(text) {
    if (!text || typeof text !== 'string') return '';

    let cleaned = text
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .replace(/[\u2022\u00B7\u25CF\u25AA|¦]/g, ', ')
      .replace(/[^\x20-\x7E\n]/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\s*,\s*/g, ', ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    // Contextual numeric correction ONLY before nutrition units when token is numeric-like
    cleaned = cleaned.replace(
      /(^|[\s:(])([0-9OoIl]+(?:[.,][0-9OoIl]+)?)\s*(kcal|kj|mg|mcg|ug|gm|gms|g|ml|%)\b/gi,
      (full, prefix, numToken, unit) => {
        const hasDigitOrSingleAmbiguous = /\d/.test(numToken) || /^[OoIl]$/.test(numToken);
        if (!hasDigitOrSingleAmbiguous) return full;
        const fixedNum = numToken
          .replace(/[Oo]/g, '0')
          .replace(/[lI]/g, '1')
          .replace(/,/g, '.');
        return `${prefix}${fixedNum} ${unit}`;
      }
    );

    return cleaned;
  }

  /**
   * Backward-compatible alias for normalizeOcrText
   */
  cleanExtractedText(text) {
    return this.normalizeOcrText(text);
  }

  /**
   * Detect whether a line belongs to a nutrition facts table rather than an ingredient list.
   */
  isNutritionTableLine(line) {
    if (!line) return false;
    const trimmed = line.trim();
    if (!trimmed) return true;

    if (/^(?:nutrition(?:al)?\s*(?:information|facts|profile|panel|table|value)?|amount\s*per|serving\s*size|servings?\s*per|%\s*(?:daily\s*value|rda)|per\s*100\s*(?:gm|gms|grams?|g|ml)|per\s*serv(?:e|ing)|per\s*pack)/i.test(trimmed)) {
      return true;
    }

    if (/^(?:energy|calories|total\s*fat|sat\.?\s*fat(?:ty\s*acids|s)?|saturated\s*fats?(?:ty\s*acids)?|saturates|trans\s*fat|monounsaturated|polyunsaturated|cholesterol|sodium|salt|total\s*carbohydrates?|carbohydrates?|of\s*which\s*sugars?|total\s*sugars?|added\s*sugars?|sugars?|dietary\s*fib(?:er|re)|fib(?:er|re)|proteins?|calcium|iron|potassium|vitamin\s*[a-z0-9]+)\b(?:\s*[:\-]|\s+\d|\s*\()/i.test(trimmed)) {
      return true;
    }

    // Lines that are predominantly numeric/unit cells (e.g., "450 kcal 135 kcal" or "12.5 g")
    if (/^(?:[\d.]+\s*(?:kcal|kj|mg|mcg|ug|gm|gms|g|ml|%)\s*)+$/i.test(trimmed)) {
      return true;
    }

    return false;
  }

  /**
   * Extract the ingredients list portion separately from nutrition facts table.
   * Returns a string by default for backward compatibility, or structured metadata when detailed=true.
   */
  extractIngredientsSection(text, detailed = false) {
    const failResult = {
      ingredientsText: '',
      ingredientsFound: false,
      ingredientsUncertain: true,
      extractionMethod: 'not_found'
    };

    if (!text) return detailed ? failResult : '';

    // 1. Prefer explicit Ingredients heading (multi-line continuation until nutrition/metadata section)
    const explicitMatch = text.match(
      /(?:^|\n|\.\s+)\s*(?:ingredients?|composition)\s*(?:list)?\s*[:\-.]?\s*([\s\S]+?)(?=\n\s*(?:nutrition(?:al)?\s*(?:information|facts|panel|table|value)|amount\s*per|serving\s*size|per\s*100\s*(?:gm|gms|grams?|g|ml)|per\s*serv(?:e|ing)|allergen|allergy\s*advice|storage|best\s*before|manufactured|packed\s*by|net\s*weight|mrp)\b|$)/i
    );

    if (explicitMatch && explicitMatch[1]) {
      const candidateLines = explicitMatch[1]
        .split('\n')
        .map(l => l.trim())
        .filter(l => l && !this.isNutritionTableLine(l));
      const joined = candidateLines.join(' ').replace(/\s+/g, ' ').trim();
      if (joined.length >= 10) {
        const res = {
          ingredientsText: joined,
          ingredientsFound: true,
          ingredientsUncertain: false,
          extractionMethod: 'explicit_heading'
        };
        return detailed ? res : res.ingredientsText;
      }
    }

    // 2. No explicit heading: strip all nutrition-table lines and evaluate only remaining non-nutrition lines
    const nonNutritionLines = text
      .split('\n')
      .map(l => l.trim())
      .filter(l => l && !this.isNutritionTableLine(l));

    const remainder = nonNutritionLines.join(' ').replace(/\s+/g, ' ').trim();

    // Only accept unheaded text if it genuinely looks like a comma-separated food ingredient list
    const commaCount = (remainder.match(/,/g) || []).length;
    if (remainder.length >= 15 && commaCount >= 1 && this.looksLikeIngredients(remainder)) {
      const res = {
        ingredientsText: remainder,
        ingredientsFound: true,
        ingredientsUncertain: true,
        extractionMethod: 'unheaded_filtered'
      };
      return detailed ? res : res.ingredientsText;
    }

    return detailed ? failResult : '';
  }

  /**
   * Detect column order on multi-column nutrition headers (e.g. "Per 100g | Per Serving (30g)").
   */
  detectNutritionColumns(text) {
    const lines = text.split('\n');
    for (const line of lines) {
      const markers = [];
      const patterns = [
        { basis: 'per_100ml', regex: /\b(?:per|\/)\s*100\s*ml\b/ig },
        { basis: 'per_100g', regex: /\b(?:per|\/)\s*100\s*(?:gm|gms|grams?|g)\b/ig },
        { basis: 'per_serving', regex: /\b(?:per|\/)\s*serv(?:e|ing)\b/ig },
        { basis: 'per_package', regex: /\b(?:per|\/)\s*pack(?:age)?\b/ig }
      ];
      for (const p of patterns) {
        let m;
        while ((m = p.regex.exec(line)) !== null) {
          markers.push({ basis: p.basis, index: m.index });
        }
      }
      if (markers.length >= 2) {
        markers.sort((a, b) => a.index - b.index);
        // Deduplicate adjacent identical bases
        const ordered = [];
        for (const m of markers) {
          if (ordered[ordered.length - 1] !== m.basis) ordered.push(m.basis);
        }
        if (ordered.length >= 2) return ordered;
      }
    }
    return null;
  }

  /**
   * Extract numeric nutrition values with strict reference-basis isolation.
   * - Never mixes per-serving values into per-100g/ml fields.
   * - Separately captures per-serving values in `servingNutrition`.
   * - Marks ambiguous multi-basis text as `basis: 'ambiguous'` without guessing.
   */
  extractNutritionFromOcr(text) {
    const makeEmptyBucket = () => ({
      calories: null,
      sugar: null,
      sodium: null,
      sodiumDerived: false,
      salt: null,
      fat: null,
      saturatedFat: null,
      protein: null,
      fiber: null,
      carbohydrates: null
    });

    const empty = {
      ...makeEmptyBucket(),
      servingNutrition: null,
      basis: 'unknown',
      basisLabel: 'Reference basis not detected on label',
      basisUncertain: true,
      ambiguousFields: []
    };

    if (!text) return empty;

    const has100ml = /\b(?:per|\/)\s*100\s*ml\b/i.test(text);
    const has100g = /\b(?:per|\/)\s*100\s*(?:gm|gms|grams?|g)\b/i.test(text);
    const hasServing = /\b(?:per|\/)\s*serv(?:e|ing)\b/i.test(text);
    const hasPackage = /\b(?:per|\/)\s*pack(?:age)?\b/i.test(text);

    const basisCount = [has100ml, has100g, hasServing, hasPackage].filter(Boolean).length;
    const multiColumns = this.detectNutritionColumns(text);

    const parseRowValues = (line, unitPattern) => {
      const values = [];
      const regex = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${unitPattern})\\b`, 'gi');
      let m;
      while ((m = regex.exec(line)) !== null) {
        const val = parseFloat(m[1]);
        if (Number.isFinite(val)) {
          values.push({ value: val, unit: m[2].toLowerCase() });
        }
      }
      return values;
    };

    // Case 1: Multi-column nutrition table with detected column header order
    if (multiColumns && multiColumns.length >= 2) {
      const per100Bucket = makeEmptyBucket();
      const servingBucket = makeEmptyBucket();
      const ambiguousFields = [];
      const per100Key = multiColumns.includes('per_100ml') ? 'per_100ml' : (multiColumns.includes('per_100g') ? 'per_100g' : null);
      const per100Idx = per100Key ? multiColumns.indexOf(per100Key) : -1;
      const servingIdx = multiColumns.indexOf('per_serving');

      const lines = text.split('\n');
      const assignFromRow = (line, field, unitPattern, transformFn = (v) => Math.round(v * 100) / 100) => {
        const vals = parseRowValues(line, unitPattern);
        if (vals.length === 0) return;
        if (vals.length < multiColumns.length) {
          // Ambiguous single value in a multi-column table: do not guess which column it belongs to
          ambiguousFields.push(field);
          return;
        }
        if (per100Idx >= 0 && vals[per100Idx]) {
          per100Bucket[field] = transformFn(vals[per100Idx].value, vals[per100Idx].unit);
        }
        if (servingIdx >= 0 && vals[servingIdx]) {
          servingBucket[field] = transformFn(vals[servingIdx].value, vals[servingIdx].unit);
        }
      };

      for (const line of lines) {
        if (/(?:energy|calories)/i.test(line)) {
          const kcalVals = parseRowValues(line, 'kcal');
          if (kcalVals.length >= multiColumns.length) {
            if (per100Idx >= 0 && kcalVals[per100Idx]) per100Bucket.calories = Math.round(kcalVals[per100Idx].value * 10) / 10;
            if (servingIdx >= 0 && kcalVals[servingIdx]) servingBucket.calories = Math.round(kcalVals[servingIdx].value * 10) / 10;
          } else if (kcalVals.length === 0) {
            const kjVals = parseRowValues(line, 'kj');
            if (kjVals.length >= multiColumns.length) {
              if (per100Idx >= 0 && kjVals[per100Idx]) per100Bucket.calories = Math.round((kjVals[per100Idx].value / 4.184) * 10) / 10;
              if (servingIdx >= 0 && kjVals[servingIdx]) servingBucket.calories = Math.round((kjVals[servingIdx].value / 4.184) * 10) / 10;
            } else if (kjVals.length > 0) {
              ambiguousFields.push('calories');
            }
          } else {
            ambiguousFields.push('calories');
          }
        }
        if (/(?:total\s+sugars?|of\s+which\s+sugars?|sugars?)/i.test(line)) {
          assignFromRow(line, 'sugar', 'gm|g');
        }
        if (/\bsodium\b/i.test(line)) {
          assignFromRow(line, 'sodium', 'mg|gm|g', (v, unit) =>
            unit === 'g' || unit === 'gm' ? Math.round(v * 1000 * 10) / 10 : Math.round(v * 10) / 10
          );
        }
        if (/\bsalt\b/i.test(line)) {
          assignFromRow(line, 'salt', 'gm|g', (v) => Math.round(v * 1000) / 1000);
        }
        if (/(?:sat\.?\s*fat(?:ty\s*acids|s)?|saturated\s*fats?(?:ty\s*acids)?|saturates)/i.test(line)) {
          assignFromRow(line, 'saturatedFat', 'gm|g');
        } else if (/(?:total\s*fat|\bfat\b)/i.test(line)) {
          assignFromRow(line, 'fat', 'gm|g');
        }
        if (/\bproteins?\b/i.test(line)) {
          assignFromRow(line, 'protein', 'gm|g');
        }
        if (/(?:dietary\s*)?fib(?:er|re)/i.test(line)) {
          assignFromRow(line, 'fiber', 'gm|g');
        }
        if (/(?:total\s*)?carbohydrates?/i.test(line)) {
          assignFromRow(line, 'carbohydrates', 'gm|g');
        }
      }

      if (per100Bucket.sodium === null && per100Bucket.salt !== null) {
        per100Bucket.sodium = Math.round((per100Bucket.salt / 2.5) * 1000 * 10) / 10;
        per100Bucket.sodiumDerived = true;
      }
      if (servingBucket.sodium === null && servingBucket.salt !== null) {
        servingBucket.sodium = Math.round((servingBucket.salt / 2.5) * 1000 * 10) / 10;
        servingBucket.sodiumDerived = true;
      }

      const hasServingData = servingIdx >= 0 && Object.values(servingBucket).some(v => typeof v === 'number');
      return {
        ...per100Bucket,
        servingNutrition: hasServingData ? servingBucket : null,
        basis: per100Key || 'per_serving',
        basisLabel: per100Key === 'per_100ml' ? 'per 100 ml' : (per100Key === 'per_100g' ? 'per 100 g' : 'per serving'),
        basisUncertain: per100Key === null,
        ambiguousFields: [...new Set(ambiguousFields)]
      };
    }

    // Case 2: Multiple bases mentioned without an aligned multi-column header -> ambiguous, do not guess
    if (basisCount >= 2) {
      return {
        ...empty,
        basis: 'ambiguous',
        basisLabel: 'Multiple reference bases detected without clear column alignment',
        basisUncertain: true
      };
    }

    // Case 3: Single clear basis (or unknown basis)
    const extractNum = (regex) => {
      const m = text.match(regex);
      if (!m) return null;
      const val = parseFloat(m[1]);
      return Number.isFinite(val) ? Math.round(val * 100) / 100 : null;
    };

    const bucket = makeEmptyBucket();
    let calories = extractNum(/(?:energy|calories)\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*kcal\b/i);
    if (calories === null) {
      const kj = extractNum(/(?:energy)\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*kj\b/i);
      if (kj !== null) {
        calories = Math.round((kj / 4.184) * 10) / 10;
      }
    }
    bucket.calories = calories;
    bucket.sugar = extractNum(/(?:total\s+sugars?|of\s+which\s+sugars?|sugars?)\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*(?:gm|g)\b/i);

    let sodium = extractNum(/\bsodium\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*mg\b/i);
    let sodiumDerived = false;
    if (sodium === null) {
      const sodiumG = extractNum(/\bsodium\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*(?:gm|g)\b/i);
      if (sodiumG !== null) {
        sodium = Math.round(sodiumG * 1000 * 10) / 10;
      }
    }
    const salt = extractNum(/\bsalt\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*(?:gm|g)\b/i);
    if (sodium === null && salt !== null) {
      sodium = Math.round((salt / 2.5) * 1000 * 10) / 10;
      sodiumDerived = true;
    }
    bucket.sodium = sodium;
    bucket.sodiumDerived = sodiumDerived;
    bucket.salt = salt;
    bucket.saturatedFat = extractNum(/(?:sat\.?\s*fat(?:ty\s*acids|s)?|saturated\s*fats?(?:ty\s*acids)?|saturates)\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*(?:gm|g)\b/i);
    bucket.fat = extractNum(/(?:total\s*fat|(?<!saturated\s+)(?<!sat\.?\s+)(?<!unsaturated\s+)(?<!trans\s+)\bfat)\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*(?:gm|g)\b/i);
    bucket.protein = extractNum(/\bproteins?\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*(?:gm|g)\b/i);
    bucket.fiber = extractNum(/(?:dietary\s*)?fib(?:er|re)\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*(?:gm|g)\b/i);
    bucket.carbohydrates = extractNum(/(?:total\s*)?carbohydrates?\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*(?:gm|g)\b/i);

    if (has100ml) {
      return { ...bucket, servingNutrition: null, basis: 'per_100ml', basisLabel: 'per 100 ml', basisUncertain: false, ambiguousFields: [] };
    }
    if (has100g) {
      return { ...bucket, servingNutrition: null, basis: 'per_100g', basisLabel: 'per 100 g', basisUncertain: false, ambiguousFields: [] };
    }
    if (hasServing || hasPackage) {
      // Preserve per-serving / per-package separately; keep top-level per-100g fields null so serving values are never compared as per-100g
      return {
        ...makeEmptyBucket(),
        servingNutrition: bucket,
        basis: hasServing ? 'per_serving' : 'per_package',
        basisLabel: hasServing ? 'per serving' : 'per package',
        basisUncertain: false,
        ambiguousFields: []
      };
    }

    // No reference basis stated on the label: mark uncertain and keep values out of per-100g comparisons
    return {
      ...makeEmptyBucket(),
      servingNutrition: null,
      basis: 'unknown',
      basisLabel: 'Reference basis not detected on label',
      basisUncertain: true,
      ambiguousFields: Object.keys(bucket).filter(k => typeof bucket[k] === 'number')
    };
  }

  looksLikeIngredients(text) {
    if (!text) return false;
    // Only consider food ingredient terms (exclude pure nutrition-panel words like protein/fat/vitamin/calcium)
    const ingredientKeywords = [
      'ingredient', 'ingredients', 'flour', 'maida', 'atta', 'wheat', 'corn', 'oat', 'oats', 'rice', 'millet', 'ragi',
      'sugar', 'salt', 'oil', 'palm oil', 'palmolein', 'water', 'milk', 'cocoa', 'chocolate', 'butter', 'cream', 'ghee',
      'starch', 'spice', 'spices', 'emulsifier', 'preservative', 'soy', 'lecithin', 'yeast', 'baking', 'flavour', 'flavor',
      'glucose', 'fructose', 'syrup', 'honey', 'jaggery', 'maltodextrin', 'dextrose',
      'almond', 'almonds', 'peanut', 'peanuts', 'cashew', 'walnut', 'chia', 'sesame', 'raisins',
      'edible', 'vegetable', 'potato', 'onion', 'garlic', 'ginger', 'tomato', 'chilli', 'pepper', 'cumin', 'turmeric',
      'besan', 'gram', 'lentil', 'dal', 'seasoning', 'condiment', 'condiments', 'acidity', 'regulator',
      'antioxidant', 'raising', 'stabiliser', 'stabilizer', 'thickener', 'vinegar', 'citric'
    ];

    const lowerText = text.toLowerCase();
    let keywordCount = 0;
    for (const keyword of ingredientKeywords) {
      const pattern = new RegExp(`(?:^|[^a-z0-9])${keyword}(?:$|[^a-z0-9])`, 'i');
      if (pattern.test(lowerText)) {
        keywordCount++;
      }
    }

    return keywordCount >= 2 || (keywordCount >= 1 && /,/.test(text) && text.length >= 18);
  }
}

module.exports = new OCRService();