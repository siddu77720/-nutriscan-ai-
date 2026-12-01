// backend/services/ocrService.js - SAFE CONTEXTUAL OCR NORMALIZATION & SEPARATE EXTRACTION
const axios = require('axios');
const FormData = require('form-data');

class OCRService {
  /**
   * Extract ingredients and nutrition text from an uploaded label image via OCR.space.
   * Preserves raw OCR text, never uses global O->0 / l->1 substitutions,
   * never fabricates nutrient values or confidence scores, and never substitutes barcode data.
   */
  async extractIngredientsFromImage(imageBuffer, mimeType = 'image/jpeg') {
    try {
      console.log('🔄 Starting OCR with OCR.space API...');

      if (!imageBuffer || imageBuffer.length < 100) {
        return {
          success: false,
          error: '❌ Image not clear or empty. Please upload a clearer image.',
          extractedText: '',
          rawText: '',
          ingredientsText: '',
          extractedNutrition: null,
          confidence: null,
          confidenceSource: 'not_available',
          source: 'ocr.space'
        };
      }

      if (!process.env.OCR_SPACE_API_KEY) {
        console.error('❌ OCR_SPACE_API_KEY not set in environment variables');
        return {
          success: false,
          error: '❌ OCR service not configured. Please contact support.',
          extractedText: '',
          rawText: '',
          ingredientsText: '',
          extractedNutrition: null,
          confidence: null,
          confidenceSource: 'not_available',
          source: 'ocr.space'
        };
      }

      const ext = (mimeType && mimeType.split('/')[1]) || 'jpg';
      const formData = new FormData();
      formData.append('apikey', process.env.OCR_SPACE_API_KEY);
      formData.append('file', imageBuffer, {
        filename: `label.${ext}`,
        contentType: mimeType || 'image/jpeg'
      });
      formData.append('language', 'eng');
      formData.append('isOverlayRequired', 'false');
      formData.append('isTable', 'true');

      const response = await axios.post('https://api.ocr.space/parse/image', formData, {
        headers: {
          ...formData.getHeaders()
        },
        timeout: 25000
      });

      const result = response.data;

      if (result && result.IsErroredOnProcessing) {
        const msg = Array.isArray(result.ErrorMessage)
          ? result.ErrorMessage.join('; ')
          : (result.ErrorMessage || 'OCR processing error');
        console.error('❌ OCR.space processing error:', msg);
        return {
          success: false,
          error: '❌ Could not process this image. Please upload a clearer photo of the ingredients label.',
          extractedText: '',
          rawText: '',
          ingredientsText: '',
          extractedNutrition: null,
          confidence: null,
          confidenceSource: 'not_available',
          source: 'ocr.space'
        };
      }

      if (result && result.OCRExitCode === 1 && Array.isArray(result.ParsedResults) && result.ParsedResults.length > 0) {
        const parsed = result.ParsedResults[0];
        const rawText = typeof parsed.ParsedText === 'string' ? parsed.ParsedText : '';

        // Only report confidence if OCR.space actually returned a numeric confidence field
        const providerConfidence =
          typeof parsed.MeanConfidence === 'number'
            ? parsed.MeanConfidence
            : (typeof parsed.Confidence === 'number' ? parsed.Confidence : null);

        console.log(`📝 Raw OCR text length: ${rawText.length} chars`);
        console.log(`📊 Provider confidence: ${providerConfidence !== null ? `${providerConfidence}%` : 'not supplied by OCR.space'}`);

        const processed = this.processOcrText(rawText, providerConfidence);
        if (processed.success) {
          return processed;
        }
      }

      console.log('❌ OCR failed - no valid ingredients detected');
      return {
        success: false,
        error: '❌ Could not detect ingredients. Please upload a CLEAR image of the INGREDIENTS LIST. Make sure the text is readable and well-lit.',
        extractedText: '',
        rawText: '',
        ingredientsText: '',
        extractedNutrition: null,
        confidence: null,
        confidenceSource: 'not_available',
        source: 'ocr.space'
      };
    } catch (error) {
      console.error('❌ OCR Error:', error.message);

      if (error.response?.status === 403 || error.response?.status === 401) {
        return {
          success: false,
          error: '❌ Invalid OCR API key. Please check your configuration.',
          extractedText: '',
          rawText: '',
          ingredientsText: '',
          extractedNutrition: null,
          confidence: null,
          confidenceSource: 'not_available',
          source: 'ocr.space'
        };
      }

      return {
        success: false,
        error: '❌ OCR service error. Please try again with a clearer image.',
        extractedText: '',
        rawText: '',
        ingredientsText: '',
        extractedNutrition: null,
        confidence: null,
        confidenceSource: 'not_available',
        source: 'ocr.space'
      };
    }
  }

  /**
   * Process raw OCR text into normalized text, ingredients section, and extracted nutrition.
   * Separated for deterministic unit testing.
   */
  processOcrText(rawText, providerConfidence = null) {
    if (!rawText || typeof rawText !== 'string' || rawText.trim().length <= 20) {
      return {
        success: false,
        extractedText: '',
        rawText: rawText || '',
        ingredientsText: '',
        extractedNutrition: null,
        confidence: providerConfidence,
        confidenceSource: providerConfidence !== null ? 'ocr.space' : 'not_provided_by_provider',
        source: 'ocr.space'
      };
    }

    const normalizedText = this.normalizeOcrText(rawText);
    const ingredientsText = this.extractIngredientsSection(normalizedText);
    const extractedNutrition = this.extractNutritionFromOcr(normalizedText);
    const hasIngredients = this.looksLikeIngredients(ingredientsText || normalizedText);

    if (!hasIngredients || normalizedText.length <= 25) {
      return {
        success: false,
        extractedText: normalizedText,
        rawText,
        ingredientsText,
        extractedNutrition,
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
      ingredientsText: ingredientsText || normalizedText,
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
      .replace(/[^\x20-\x7E\n]/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    // Contextual numeric correction ONLY before nutrition units when token is numeric-like
    cleaned = cleaned.replace(
      /(^|[\s:(])([0-9OoIl]+(?:[.,][0-9OoIl]+)?)\s*(kcal|kj|mg|mcg|ug|g|ml|%)\b/gi,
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
   * Extract the ingredients list portion separately from nutrition facts table when labeled.
   */
  extractIngredientsSection(text) {
    if (!text) return '';
    const match = text.match(/ingredients?\s*[:\-]?\s*([\s\S]+?)(?=\n\s*(?:nutrition(?:al)?\s*(?:information|facts)|allergen|storage|best before|manufactured|packed by|net weight|mrp)\b|$)/i);
    if (match && match[1] && match[1].trim().length >= 15) {
      return match[1].replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
    }
    return text.replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  /**
   * Extract numeric nutrition values only when explicitly readable in OCR text.
   * Missing/unreadable fields remain null (never fabricated).
   */
  extractNutritionFromOcr(text) {
    const empty = {
      calories: null,
      sugar: null,
      sodium: null,
      sodiumDerived: false,
      salt: null,
      fat: null,
      saturatedFat: null,
      protein: null,
      fiber: null,
      carbohydrates: null,
      basis: 'unknown',
      basisLabel: 'Reference basis not detected on label'
    };

    if (!text) return empty;

    let basis = 'unknown';
    let basisLabel = 'Reference basis not detected on label';
    if (/per\s*100\s*ml\b|\/\s*100\s*ml\b/i.test(text)) {
      basis = 'per_100ml';
      basisLabel = 'per 100 ml';
    } else if (/per\s*100\s*g\b|\/\s*100\s*g\b/i.test(text)) {
      basis = 'per_100g';
      basisLabel = 'per 100 g';
    } else if (/per\s*serv(?:e|ing)\b/i.test(text)) {
      basis = 'per_serving';
      basisLabel = 'per serving';
    }

    const extractNum = (regex) => {
      const m = text.match(regex);
      if (!m) return null;
      const val = parseFloat(m[1]);
      return Number.isFinite(val) ? Math.round(val * 100) / 100 : null;
    };

    // Energy: prefer kcal, otherwise convert kJ / 4.184
    let calories = extractNum(/(?:energy|calories)\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*kcal\b/i);
    if (calories === null) {
      const kj = extractNum(/(?:energy)\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*kj\b/i);
      if (kj !== null) {
        calories = Math.round((kj / 4.184) * 10) / 10;
      }
    }

    // Sugar (exclude "of which sugars" duplicate mismatch; prefer "total sugars" / "sugars" / "sugar")
    const sugar = extractNum(/(?:total\s+sugars?|of\s+which\s+sugars?|sugars?)\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*g\b/i);

    // Sodium (mg or g -> mg; if only salt is present, derive sodium = salt / 2.5 * 1000)
    let sodium = extractNum(/\bsodium\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*mg\b/i);
    let sodiumDerived = false;
    if (sodium === null) {
      const sodiumG = extractNum(/\bsodium\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*g\b/i);
      if (sodiumG !== null) {
        sodium = Math.round(sodiumG * 1000 * 10) / 10;
      }
    }
    const salt = extractNum(/\bsalt\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*g\b/i);
    if (sodium === null && salt !== null) {
      sodium = Math.round((salt / 2.5) * 1000 * 10) / 10;
      sodiumDerived = true;
    }

    // Fat separation: saturatedFat vs total fat
    const saturatedFat = extractNum(/(?:saturated\s*fat(?:ty\s*acids)?|saturates)\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*g\b/i);
    const fat = extractNum(/(?:total\s*fat|(?:^|[\n,;])\s*fat)\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*g\b/i);

    const protein = extractNum(/\bproteins?\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*g\b/i);
    const fiber = extractNum(/(?:dietary\s*)?fib(?:er|re)\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*g\b/i);
    const carbohydrates = extractNum(/(?:total\s*)?carbohydrates?\s*[:\-]?\s*(\d+(?:\.\d+)?)\s*g\b/i);

    return {
      calories,
      sugar,
      sodium,
      sodiumDerived,
      salt,
      fat,
      saturatedFat,
      protein,
      fiber,
      carbohydrates,
      basis,
      basisLabel
    };
  }

  looksLikeIngredients(text) {
    if (!text) return false;
    const ingredientKeywords = [
      'ingredient', 'ingredients', 'contains', 'sugar', 'salt',
      'oil', 'flour', 'water', 'protein', 'fat', 'calcium',
      'vitamin', 'preservative', 'natural', 'artificial',
      'enriched', 'bleached', 'unbleached', 'wheat', 'corn', 'soy',
      'milk', 'cocoa', 'starch', 'spices', 'emulsifier', 'maida'
    ];

    const lowerText = text.toLowerCase();
    let keywordCount = 0;
    for (const keyword of ingredientKeywords) {
      const pattern = new RegExp(`(?:^|[^a-z0-9])${keyword}(?:$|[^a-z0-9])`, 'i');
      if (pattern.test(lowerText)) {
        keywordCount++;
      }
    }

    return keywordCount >= 2 || (keywordCount >= 1 && text.length > 60);
  }
}

module.exports = new OCRService();