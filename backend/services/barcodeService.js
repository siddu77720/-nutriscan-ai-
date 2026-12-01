// backend/services/barcodeService.js - UPDATED WITH RETRY LOGIC

const axios = require('axios');

class BarcodeService {
  constructor() {
    // Cache to avoid repeated API calls
    this.cache = new Map();
    
    // Open Food Facts API endpoints
    this.INDIA_API = 'https://india.openfoodfacts.org/api/v0/product';
    this.WORLD_API = 'https://world.openfoodfacts.org/api/v0/product';
    
    console.log('✅ Barcode Service initialized');
    console.log(`📦 Using India API: ${this.INDIA_API}`);
    console.log(`🌍 Using World API: ${this.WORLD_API}`);
  }

  /**
   * Get product by barcode
   * First tries India API, then World API
   */
  async getProductByBarcode(barcode) {
    // Check cache first
    if (this.cache.has(barcode)) {
      const cached = this.cache.get(barcode);
      // Return cached data if less than 30 days old
      if (Date.now() - cached.timestamp < 30 * 24 * 60 * 60 * 1000) {
        console.log(`📦 Cache hit for barcode: ${barcode}`);
        return cached.data;
      }
      // Remove expired cache
      this.cache.delete(barcode);
    }

    // Try World API first (more stable)
    console.log(`🔍 Trying World API for: ${barcode}`);
    let product = await this.fetchFromAPI(this.WORLD_API, barcode);
    
    // If not found in World, try India API
    if (!product) {
      console.log(`🔍 Trying India API for: ${barcode}`);
      product = await this.fetchFromAPI(this.INDIA_API, barcode);
    }

    // If still not found, return error
    if (!product) {
      return {
        success: false,
        error: 'Product not found in database. Try manual entry or search by name.'
      };
    }

    // Cache the product
    this.cache.set(barcode, {
      data: product,
      timestamp: Date.now()
    });

    return product;
  }

  /**
   * Fetch product from a specific API endpoint with RETRY LOGIC
   */
  async fetchFromAPI(baseUrl, barcode, retryCount = 0) {
    const maxRetries = 3;
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    
    try {
      const url = `${baseUrl}/${barcode}.json`;
      console.log(`📡 Fetching: ${url}`);
      
      const response = await axios.get(url, {
        timeout: 15000,
        headers: {
          'User-Agent': 'NutriScanAI - Food Scanner App'
        }
      });

      // Check if product exists
      if (response.data && response.data.status === 1) {
        const product = response.data.product;
        return this.formatProductData(product, barcode);
      }

      return null;
    } catch (error) {
      // Server busy - retry with backoff
      if (error.response?.status === 429 || error.response?.status === 503 || error.response?.status === 502 || error.code === 'ECONNABORTED') {
        if (retryCount < maxRetries) {
          const waitTime = 2000 * Math.pow(2, retryCount);
          console.log(`⚠️ Server busy, retry ${retryCount + 1}/${maxRetries} in ${waitTime/1000}s...`);
          await delay(waitTime);
          return this.fetchFromAPI(baseUrl, barcode, retryCount + 1);
        }
      }
      
      if (error.response && error.response.status === 404) {
        console.log(`❌ Product not found: ${barcode}`);
        return null;
      }
      
      console.error(`❌ API Error for ${barcode}:`, error.message);
      return null;
    }
  }

  /**
   * Convert value to finite number or null (preserves 0!)
   */
  toFiniteNumber(val) {
    if (val === null || val === undefined || val === '') return null;
    const num = Number(val);
    return Number.isFinite(num) ? num : null;
  }

  /**
   * Round to fixed decimal places safely
   */
  roundNumber(val, decimals = 1) {
    if (val === null || val === undefined) return null;
    const factor = Math.pow(10, decimals);
    return Math.round(val * factor) / factor;
  }

  /**
   * Decode common HTML entities in Open Food Facts ingredient strings
   */
  decodeHtmlEntities(text) {
    if (!text || typeof text !== 'string') return '';
    return text
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Normalize Open Food Facts nutriments with strict unit conversion and reference basis tracking.
   * Never guesses ambiguous energy units, never substitutes total fat for saturated fat,
   * and converts sodium grams to mg (or explicitly derives from salt / 2.5 when sodium is missing).
   */
  extractNutrition(product) {
    const nutriments = product?.nutriments || {};
    const dataPer = (product?.nutrition_data_per || '').toLowerCase().trim();
    const servingSize = product?.serving_size ? String(product.serving_size).trim() : null;

    const has100gKeys = [
      'energy-kcal_100g',
      'energy-kj_100g',
      'energy_100g',
      'sugars_100g',
      'sodium_100g',
      'salt_100g',
      'fat_100g',
      'saturated-fat_100g',
      'proteins_100g',
      'fiber_100g',
      'carbohydrates_100g'
    ].some(k => this.toFiniteNumber(nutriments[k]) !== null);

    const hasServingKeys = [
      'energy-kcal_serving',
      'energy-kj_serving',
      'energy_serving',
      'sugars_serving',
      'sodium_serving',
      'salt_serving',
      'fat_serving',
      'saturated-fat_serving',
      'proteins_serving',
      'fiber_serving',
      'carbohydrates_serving'
    ].some(k => this.toFiniteNumber(nutriments[k]) !== null);

    let suffix = '_100g';
    let basis = 'unknown';
    let basisLabel = 'Reference basis unknown';

    if (has100gKeys && dataPer !== 'serving') {
      suffix = '_100g';
      if (dataPer === '100ml') {
        basis = 'per_100ml';
        basisLabel = 'per 100 ml';
      } else {
        basis = 'per_100g';
        basisLabel = 'per 100 g';
      }
    } else if (hasServingKeys) {
      suffix = '_serving';
      basis = 'per_serving';
      basisLabel = servingSize ? `per serving (${servingSize})` : 'per serving';
    } else if (has100gKeys) {
      suffix = '_100g';
      basis = dataPer === '100ml' ? 'per_100ml' : 'per_100g';
      basisLabel = dataPer === '100ml' ? 'per 100 ml' : 'per 100 g';
    }

    const getField = (key) => this.toFiniteNumber(nutriments[`${key}${suffix}`]);

    // 1. Energy conversion: prefer energy-kcal, else convert energy-kj / 4.184
    let calories = null;
    let caloriesSource = null;
    const kcalVal = getField('energy-kcal');
    const kjVal = getField('energy-kj');
    const genericEnergy = getField('energy');
    const energyUnit = (nutriments.energy_unit || '').toLowerCase().trim();

    if (kcalVal !== null) {
      calories = this.roundNumber(kcalVal, 1);
      caloriesSource = `energy-kcal${suffix}`;
    } else if (kjVal !== null) {
      calories = this.roundNumber(kjVal / 4.184, 1);
      caloriesSource = `converted_kj${suffix}`;
    } else if (genericEnergy !== null) {
      // In Open Food Facts, normalized energy_100g / energy_serving is kJ unless energy-kcal was set
      if (suffix === '_100g' || suffix === '_serving') {
        calories = this.roundNumber(genericEnergy / 4.184, 1);
        caloriesSource = `converted_energy_kj${suffix}`;
      } else if (energyUnit === 'kcal') {
        calories = this.roundNumber(genericEnergy, 1);
        caloriesSource = 'energy_value_kcal';
      } else if (energyUnit === 'kj') {
        calories = this.roundNumber(genericEnergy / 4.184, 1);
        caloriesSource = 'energy_value_kj';
      }
    } else {
      // Fallback only if _value is explicitly kcal or kJ and no 100g/serving key existed
      const fallbackEnergyVal = this.toFiniteNumber(nutriments.energy_value);
      if (fallbackEnergyVal !== null && !has100gKeys && !hasServingKeys) {
        if (energyUnit === 'kcal') {
          calories = this.roundNumber(fallbackEnergyVal, 1);
          caloriesSource = 'energy_value_kcal';
        } else if (energyUnit === 'kj') {
          calories = this.roundNumber(fallbackEnergyVal / 4.184, 1);
          caloriesSource = 'energy_value_kj';
        }
      }
    }

    // 2. Sodium conversion: normalized OFF sodium_100g / sodium_serving is in grams -> * 1000 for mg
    let sodium = null;
    let sodiumDerived = false;
    const sodiumG = getField('sodium');
    const saltG = getField('salt');

    if (sodiumG !== null) {
      sodium = this.roundNumber(sodiumG * 1000, 1);
      sodiumDerived = false;
    } else if (!has100gKeys && !hasServingKeys) {
      const rawSodiumVal = this.toFiniteNumber(nutriments.sodium_value);
      const sodiumUnit = (nutriments.sodium_unit || '').toLowerCase().trim();
      if (rawSodiumVal !== null) {
        if (sodiumUnit === 'mg') {
          sodium = this.roundNumber(rawSodiumVal, 1);
        } else if (sodiumUnit === 'g') {
          sodium = this.roundNumber(rawSodiumVal * 1000, 1);
        }
      }
    }

    // If sodium is still unavailable but salt is available, derive sodium = salt / 2.5 (EU/OFF standard: salt = sodium * 2.5)
    if (sodium === null && saltG !== null) {
      sodium = this.roundNumber((saltG / 2.5) * 1000, 1);
      sodiumDerived = true;
    }

    // 3. Fat separation: never substitute total fat for saturated fat
    const fat = this.roundNumber(getField('fat'), 2);
    const saturatedFat = this.roundNumber(getField('saturated-fat'), 2);

    // 4. Other normalized nutrients (preserving 0 values)
    const sugar = this.roundNumber(getField('sugars'), 2);
    const protein = this.roundNumber(getField('proteins'), 2);
    const fiber = this.roundNumber(getField('fiber'), 2);
    const carbohydrates = this.roundNumber(getField('carbohydrates'), 2);
    const salt = this.roundNumber(saltG, 3);

    const fieldSources = {
      calories: calories === null ? 'unavailable' : (caloriesSource && caloriesSource.includes('converted') ? 'converted_from_kj' : 'direct'),
      sugar: sugar === null ? 'unavailable' : 'direct',
      sodium: sodium === null ? 'unavailable' : (sodiumDerived ? 'derived_from_salt' : 'direct'),
      fat: fat === null ? 'unavailable' : 'direct',
      saturatedFat: saturatedFat === null ? 'unavailable' : 'direct',
      protein: protein === null ? 'unavailable' : 'direct',
      fiber: fiber === null ? 'unavailable' : 'direct',
      carbohydrates: carbohydrates === null ? 'unavailable' : 'direct'
    };

    const nutritionObj = {
      calories,
      caloriesSource,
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
      basisLabel,
      servingSize,
      fieldSources
    };

    return nutritionObj;
  }

  /**
   * Assess upstream Open Food Facts data quality without modifying or fabricating values.
   * Flags suspicious energy entries (e.g. Parle-G 3.4 kcal vs macro estimate), kJ/kcal mismatches,
   * and incomplete critical nutrition fields.
   */
  assessDataQuality(product, nutrition) {
    const nutriments = product?.nutriments || {};
    const suspiciousFlags = [];
    const criticalFields = ['calories', 'sugar', 'sodium', 'fat', 'saturatedFat'];
    const incompleteFields = criticalFields.filter(
      k => typeof nutrition[k] !== 'number' || !Number.isFinite(nutrition[k])
    );

    // 1. Cross-check reported kcal against Atwater macro estimate (4*carbs + 4*protein + 9*fat)
    if (
      typeof nutrition.calories === 'number' &&
      typeof nutrition.carbohydrates === 'number' &&
      typeof nutrition.protein === 'number' &&
      typeof nutrition.fat === 'number'
    ) {
      const estimatedKcal = Math.round(
        (4 * nutrition.carbohydrates + 4 * nutrition.protein + 9 * nutrition.fat) * 10
      ) / 10;
      if (estimatedKcal > 50 && Math.abs(nutrition.calories - estimatedKcal) > Math.max(100, estimatedKcal * 0.5)) {
        suspiciousFlags.push({
          field: 'calories',
          code: 'suspicious_energy_macro_mismatch',
          reported: nutrition.calories,
          expectedFromMacros: estimatedKcal,
          message: `Reported energy (${nutrition.calories} kcal) differs sharply from macro-derived estimate (~${estimatedKcal} kcal); upstream Open Food Facts entry may contain a unit or typing error.`
        });
      }
    }

    // 2. Cross-check energy-kcal_100g vs energy-kj_100g / 4.184 when both exist
    const rawKcal = this.toFiniteNumber(nutriments['energy-kcal_100g']);
    const rawKj = this.toFiniteNumber(nutriments['energy-kj_100g']);
    if (rawKcal !== null && rawKj !== null && rawKj > 0) {
      const convertedFromKj = Math.round((rawKj / 4.184) * 10) / 10;
      if (Math.abs(rawKcal - convertedFromKj) > Math.max(30, convertedFromKj * 0.25)) {
        suspiciousFlags.push({
          field: 'calories',
          code: 'upstream_kcal_kj_mismatch',
          reportedKcal: rawKcal,
          convertedFromKj,
          message: `Upstream energy-kcal_100g (${rawKcal} kcal) does not match energy-kj_100g (${rawKj} kJ ≈ ${convertedFromKj} kcal).`
        });
      }
    }

    return {
      hasSuspiciousValues: suspiciousFlags.length > 0,
      suspiciousFlags,
      isIncomplete: incompleteFields.length > 0,
      incompleteFields,
      rawAudit: {
        nutrition_data_per: product?.nutrition_data_per || null,
        serving_size: product?.serving_size || null,
        'energy-kcal_100g': rawKcal,
        'energy-kj_100g': rawKj,
        sodium_100g: this.toFiniteNumber(nutriments.sodium_100g),
        salt_100g: this.toFiniteNumber(nutriments.salt_100g),
        fat_100g: this.toFiniteNumber(nutriments.fat_100g),
        'saturated-fat_100g': this.toFiniteNumber(nutriments['saturated-fat_100g']),
        sugars_100g: this.toFiniteNumber(nutriments.sugars_100g)
      }
    };
  }

  /**
   * Format product data consistently
   * Check if ingredients are available
   */
  formatProductData(product, barcode) {
    // Extract and clean ingredients
    let ingredients = product.ingredients_text || 
                     product.ingredients_text_en || 
                     product.ingredients || 
                     '';

    ingredients = this.decodeHtmlEntities(ingredients);

    // Extract normalized nutrition data + audit data quality
    const nutrition = this.extractNutrition(product);
    const dataQuality = this.assessDataQuality(product, nutrition);

    // CHECK: Are ingredients available?
    const hasIngredients = ingredients && ingredients.length > 5;
    
    console.log(`📊 Ingredients available: ${hasIngredients ? '✅ YES' : '❌ NO'} (${ingredients.length} chars)`);

    // If NO ingredients, preserve available valid nutrition & data-quality flags
    if (!hasIngredients) {
      console.log(`⚠️ No ingredients found for: ${barcode}`);
      
      return {
        success: true,
        hasIngredients: false,
        name: product.product_name || 
              product.product_name_en || 
              'Unknown Product',
        brand: product.brands || 
               product.brand || 
               'Unknown Brand',
        barcode: barcode,
        image: product.image_url || 
               product.image_front_url || 
               '',
        ingredients: '',
        nutrition: nutrition,
        dataQuality: dataQuality,
        summary: `${product.product_name || 'Product'} by ${product.brands || 'Unknown Brand'}`,
        categories: product.categories || '',
        labels: product.labels || '',
        countries: product.countries || '',
        nutriscore: product.nutriscore_data?.grade || null,
        ecoScore: product.ecoscore_data?.grade || null,
        source: product.source || 'Open Food Facts',
        error: 'ingredients_missing',
        message: '⚠️ No ingredients found for this product in our database.',
        suggestion: '💡 Please use "Upload Image" mode to scan the ingredients label from the product packaging for accurate analysis.'
      };
    }

    // Return full product with normalized ingredients, nutrition, and dataQuality
    return {
      success: true,
      hasIngredients: true,
      name: product.product_name || 
            product.product_name_en || 
            'Unknown Product',
      brand: product.brands || 
             product.brand || 
             'Unknown Brand',
      barcode: barcode,
      image: product.image_url || 
             product.image_front_url || 
             '',
      ingredients: ingredients,
      nutrition: nutrition,
      dataQuality: dataQuality,
      summary: this.generateSummary(product),
      categories: product.categories || '',
      labels: product.labels || '',
      countries: product.countries || '',
      nutriscore: product.nutriscore_data?.grade || null,
      ecoScore: product.ecoscore_data?.grade || null,
      source: product.source || 'Open Food Facts'
    };
  }

  /**
   * Generate a summary for the product
   */
  generateSummary(product) {
    const name = product.product_name || 'Product';
    const brand = product.brands || 'Unknown Brand';
    const categories = product.categories || '';
    
    let summary = `${name} by ${brand}`;
    
    if (categories) {
      const cats = categories.split(',').slice(0, 2).join(', ');
      summary += ` - ${cats}`;
    }
    
    if (product.nutriscore_data?.grade) {
      const grade = product.nutriscore_data.grade.toUpperCase();
      summary += ` (Nutri-Score: ${grade})`;
    }
    
    return summary;
  }

  /**
   * Search products by name (for fallback)
   */
  async searchProductByName(query) {
    try {
      const url = `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(query)}&json=1&page_size=10`;
      
      console.log(`🔍 Searching: ${query}`);
      
      const response = await axios.get(url, {
        timeout: 10000,
        headers: {
          'User-Agent': 'NutriScanAI - Food Scanner App'
        }
      });

      if (response.data && response.data.products) {
        const results = response.data.products
          .filter(p => p.product_name)
          .slice(0, 10)
          .map(p => ({
            name: p.product_name,
            brand: p.brands || 'Unknown',
            barcode: p.code,
            image: p.image_url || '',
            score: this.calculateQuickScore(p.nutriments)
          }));

        return {
          success: true,
          results: results
        };
      }

      return {
        success: false,
        results: []
      };
    } catch (error) {
      console.error('Search error:', error);
      return {
        success: false,
        results: [],
        error: 'Search failed'
      };
    }
  }

  /**
   * Quick score calculation for search results
   */
  calculateQuickScore(nutriments) {
    if (!nutriments) return 5;

    const nutrition = this.extractNutrition({ nutriments, nutrition_data_per: '100g' });
    let score = 5;

    if (nutrition.sugar !== null) {
      if (nutrition.sugar > 15) score -= 2;
      else if (nutrition.sugar > 8) score -= 1;
    }

    if (nutrition.sodium !== null) {
      if (nutrition.sodium > 600) score -= 2;
      else if (nutrition.sodium > 400) score -= 1;
    }

    if (nutrition.protein !== null && nutrition.protein > 10) score += 1.5;
    if (nutrition.fiber !== null && nutrition.fiber > 5) score += 1;

    return Math.max(1, Math.min(10, Math.round(score * 10) / 10));
  }

  /**
   * Clear cache
   */
  clearCache() {
    this.cache.clear();
    console.log('🗑️ Barcode cache cleared');
  }

  /**
   * Get cache statistics
   */
  getCacheStats() {
    return {
      size: this.cache.size,
      keys: Array.from(this.cache.keys())
    };
  }
}

module.exports = new BarcodeService();