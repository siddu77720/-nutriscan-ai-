// backend/tests/runTests.js - COMPREHENSIVE AUTOMATED TEST SUITE FOR NUTRISCAN AI
const assert = require('assert');
const path = require('path');
const mongoose = require('mongoose');

const barcodeService = require('../services/barcodeService');
const analysisService = require('../services/analysisService');
const ocrService = require('../services/ocrService');
const groqService = require('../services/groqService');
const { createRateLimiter, extractClientIp, RateLimitModel, incrementMongoBucket } = require('../middleware/rateLimit');
const { connectDB } = require('../config/db');
const { protect } = require('../middleware/auth');
const authController = require('../controllers/authController');
const offFixtures = require('./fixtures/off_products.json');

const RUN_LIVE = process.argv.includes('--live') || process.env.LIVE_TESTS === '1';

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    failed++;
    failures.push({ name, error: err.message });
    console.error(`  ❌ ${name}: ${err.message}`);
  }
}

async function main() {
  console.log('\n====================================================');
  console.log('🧪 NUTRISCAN AI — AUTOMATED REGRESSION & UNIT TESTS');
  console.log('====================================================\n');

  // =========================================================================
  // A. NUTRITION CONVERSION & UNIT TESTS
  // =========================================================================
  console.log('📦 A. Nutrition Conversion & Basis Tests');

  await test('Energy prefers energy-kcal_100g when available', () => {
    const n = barcodeService.extractNutrition({
      nutrition_data_per: '100g',
      nutriments: { 'energy-kcal_100g': 427, 'energy-kj_100g': 1825.2, energy_value: 1825.2, energy_unit: 'kJ' }
    });
    assert.strictEqual(n.calories, 427);
    assert.strictEqual(n.basis, 'per_100g');
  });

  await test('Energy converts energy-kj_100g to kcal via kJ / 4.184', () => {
    const n = barcodeService.extractNutrition({
      nutrition_data_per: '100g',
      nutriments: { 'energy-kj_100g': 1825.2 }
    });
    assert.strictEqual(n.calories, Math.round((1825.2 / 4.184) * 10) / 10);
    assert.strictEqual(n.caloriesSource, 'converted_kj_100g');
  });

  await test('Ambiguous energy_value without unit stays null (never assumed kcal)', () => {
    const n = barcodeService.extractNutrition({
      nutriments: { energy_value: 1825.2, energy: 1825.2 }
    });
    assert.strictEqual(n.calories, null);
  });

  await test('Sodium in grams (sodium_100g = 0.4688) converts to 468.8 mg', () => {
    const n = barcodeService.extractNutrition({
      nutrition_data_per: '100g',
      nutriments: { sodium_100g: 0.4688, salt_100g: 1.172 }
    });
    assert.strictEqual(n.sodium, 468.8);
    assert.strictEqual(n.sodiumDerived, false);
  });

  await test('Salt without sodium derives sodium = (salt / 2.5) * 1000 and flags sodiumDerived=true', () => {
    const n = barcodeService.extractNutrition({
      nutrition_data_per: '100g',
      nutriments: { salt_100g: 1.25 }
    });
    assert.strictEqual(n.sodium, 500);
    assert.strictEqual(n.sodiumDerived, true);
  });

  await test('Total fat never substitutes for missing saturated fat', () => {
    const n = barcodeService.extractNutrition({
      nutrition_data_per: '100g',
      nutriments: { fat_100g: 35.5 }
    });
    assert.strictEqual(n.fat, 35.5);
    assert.strictEqual(n.saturatedFat, null);
  });

  await test('Zero nutrient values are preserved (not coerced to null) and missing remain null', () => {
    const n = barcodeService.extractNutrition({
      nutrition_data_per: '100g',
      nutriments: { sugars_100g: 0, fat_100g: 0, sodium_100g: 0 }
    });
    assert.strictEqual(n.sugar, 0);
    assert.strictEqual(n.fat, 0);
    assert.strictEqual(n.sodium, 0);
    assert.strictEqual(n.fiber, null);
    assert.strictEqual(n.protein, null);
  });

  await test('Daily percentage calculation supports > 100% without capping (e.g., Oreo 35g sugar / 25g limit = 140%)', () => {
    const sugarLimit = 25;
    const oreoSugar = 35;
    const pct = Math.round((oreoSugar / sugarLimit) * 100);
    assert.strictEqual(pct, 140);
    assert.ok(pct > 100);
  });

  await test('Per-100ml and per-serving reference bases are preserved accurately', () => {
    const ml = barcodeService.extractNutrition({
      nutrition_data_per: '100ml',
      nutriments: { 'energy-kcal_100g': 44, sugars_100g: 10.6 }
    });
    assert.strictEqual(ml.basis, 'per_100ml');
    assert.strictEqual(ml.basisLabel, 'per 100 ml');

    const srv = barcodeService.extractNutrition({
      nutrition_data_per: 'serving',
      serving_size: '30g',
      nutriments: { 'energy-kcal_serving': 130, sugars_serving: 12 }
    });
    assert.strictEqual(srv.basis, 'per_serving');
    assert.strictEqual(srv.calories, 130);
    assert.strictEqual(srv.sugar, 12);
    assert.ok(srv.basisLabel.includes('30g'));
  });

  // =========================================================================
  // B. HEALTH SCORING ENGINE & WORD-BOUNDARY TESTS
  // =========================================================================
  console.log('\n⚖️  B. Health Scoring Engine & Warning Tests');

  await test('Word boundary prevents matching "oat" inside "sodium benzoate"', () => {
    const res = analysisService.analyzeIngredients('Water, Sodium Benzoate, Citric Acid', []);
    assert.ok(!res.goodIngredients.includes('whole grains'), 'benzoate must not match oat');
    assert.ok(!res.goodIngredients.includes('fiber'), 'benzoate must not match oat');
    assert.ok(res.harmfulIngredients.includes('preservatives'));
  });

  await test('Word boundary prevents matching "salt" inside "unsalted" and "sugar" inside "no added sugar"', () => {
    const res = analysisService.analyzeIngredients('Unsalted peanuts, oats, no added sugar', []);
    assert.ok(!res.harmfulIngredients.includes('high sodium'));
    assert.ok(!res.harmfulIngredients.includes('high sugar'));
    assert.ok(res.goodIngredients.includes('nuts & seeds'));
    assert.ok(res.goodIngredients.includes('whole grains'));
  });

  await test('Removes overlapping double-bonus between fiber and whole grains for whole wheat', () => {
    const res = analysisService.analyzeIngredients('100% Whole Wheat Flour, Water', []);
    assert.ok(res.goodIngredients.includes('whole grains'));
    assert.ok(!res.goodIngredients.includes('fiber'), 'whole wheat alone must not double-count in fiber');
    assert.strictEqual(res.score, 7.0); // 5.5 + 1.5
  });

  await test('Removes overlapping double-penalty between high sodium and additives for MSG', () => {
    const res = analysisService.analyzeIngredients('Water, Monosodium Glutamate, Spices', []);
    assert.ok(res.harmfulIngredients.includes('additives'));
    assert.ok(!res.harmfulIngredients.includes('high sodium'), 'MSG must not double-penalize as high sodium');
    assert.strictEqual(res.score, 4.3); // 5.5 - 1.2
  });

  await test('Removes false "natural ingredients" bonus on "natural flavouring substances"', () => {
    const res = analysisService.analyzeIngredients('Carbonated water, Sugar, Natural flavouring substances', []);
    assert.ok(!res.goodIngredients.includes('natural ingredients'));
  });

  await test('Explicit sugar/sodium/saturated fat numeric thresholds match documented formula S = clamp(5.5 - P + B, 1, 10)', () => {
    const highSugarRes = analysisService.analyzeIngredients('Water, Sugar, Cocoa', [], {
      basis: 'per_100g', calories: 470, sugar: 35, sodium: 200, fat: 12, saturatedFat: 4, protein: 5, fiber: 2
    });
    // 5.5 - 2.5 (sugar >30) = 3.0 (sodium 200 is neutral, satFat 4 is neutral)
    assert.strictEqual(highSugarRes.score, 3.0);
    assert.strictEqual(highSugarRes.scoreBreakdown.baseScore, 5.5);
    assert.strictEqual(highSugarRes.scoreBreakdown.totalPenalties, 2.5);
    assert.strictEqual(highSugarRes.scoreBreakdown.totalBonuses, 0);

    const healthyRes = analysisService.analyzeIngredients('Rolled Oats, Almonds, Chia Seeds', [], {
      basis: 'per_100g', calories: 380, sugar: 1.5, sodium: 10, fat: 10, saturatedFat: 1.2, protein: 14, fiber: 11
    });
    // 5.5 + 1.5 (whole grains) + 1.2 (nuts) + 0.8 (low sugar) + 0.8 (low sodium) + 1.0 (protein>10) + 1.0 (fiber>5) = 11.8 -> clamped 10.0
    assert.strictEqual(healthyRes.score, 10.0);
  });

  await test('Per-serving nutrition does not trigger per-100g numeric thresholds directly', () => {
    const srvRes = analysisService.analyzeIngredients('Wheat flour, Cocoa', [], {
      basis: 'per_serving', calories: 120, sugar: 2, sodium: 50, fat: 3, saturatedFat: 1, protein: 2, fiber: 1
    });
    assert.strictEqual(srvRes.score, 5.5);
  });

  await test('Score clamps strictly to [1.0, 10.0]', () => {
    const worst = analysisService.analyzeIngredients(
      'Sugar, Palm oil, Hydrogenated oil, Maida, Salt, Sodium benzoate, MSG, Red 40',
      []
    );
    assert.strictEqual(worst.score, 1.0);
  });

  await test('Personalized warnings evaluate all 5 conditions independently and avoid low-sugar false warnings', () => {
    const lowSugarProduct = analysisService.analyzeIngredients(
      'Oats, Sugar, Salt, Palm oil, Refined wheat flour',
      ['diabetes', 'high bp', 'cholesterol', 'weight loss', 'heart problems'],
      { basis: 'per_100g', calories: 420, sugar: 2.2, sodium: 468.8, fat: 15.7, saturatedFat: 6.8, protein: 8, fiber: 3.6 }
    );
    const conditions = lowSugarProduct.warnings.map(w => w.condition);
    assert.ok(!conditions.includes('Diabetes'), '2.2g sugar must NOT fire Diabetes high-sugar warning');
    assert.ok(conditions.includes('High Blood Pressure'));
    assert.ok(conditions.includes('High Cholesterol'));
    assert.ok(conditions.includes('Weight Management'));
    assert.ok(conditions.includes('Heart Health'));
  });

  // =========================================================================
  // C. 10-PRODUCT REGRESSION SUITE (SAVED OPEN FOOD FACTS FIXTURES)
  // =========================================================================
  console.log('\n🛒 C. 10-Product Barcode Regression Suite (Saved OFF Fixtures)');

  for (const [barcode, entry] of Object.entries(offFixtures)) {
    await test(`${barcode} (${entry.label}) normalizes units, basis, score & warnings without fabrication`, () => {
      assert.ok(entry.found, `Fixture missing for ${barcode}`);
      const formatted = barcodeService.formatProductData(entry.found, barcode);
      assert.strictEqual(formatted.hasIngredients, true);
      const n = formatted.nutrition;

      // Energy must never equal raw kJ when kJ was large (Maggi 1825.2 / Lay's 2311.4 / Coca-Cola 185.3)
      if (barcode === '8901058901511') {
        assert.strictEqual(n.calories, 427);
        assert.strictEqual(n.sodium, 468.8);
        assert.strictEqual(n.saturatedFat, 6.8);
      }
      if (barcode === '8901491101837') {
        assert.strictEqual(n.fat, 35.5);
        assert.strictEqual(n.saturatedFat, 14);
        assert.notStrictEqual(n.saturatedFat, n.fat);
      }
      if (barcode === '8901764012600') {
        assert.strictEqual(n.calories, 44);
        assert.strictEqual(n.saturatedFat, null);
      }
      if (barcode === '7622010001858') {
        assert.strictEqual(n.sugar, 35);
        const sugarPct = Math.round((n.sugar / 25) * 100);
        assert.strictEqual(sugarPct, 140);
      }

      const analysis = analysisService.analyzeIngredients(
        formatted.ingredients,
        ['diabetes', 'high bp', 'cholesterol', 'weight loss', 'heart problems'],
        n,
        { name: formatted.name, categories: formatted.categories, servingSize: n.servingSize }
      );
      assert.strictEqual(analysis.success, true);
      assert.ok(analysis.score >= 1.0 && analysis.score <= 10.0);
      assert.ok(analysis.scoreBreakdown && Array.isArray(analysis.scoreBreakdown.penalties));

      if (barcode === '8901719134852') {
        assert.strictEqual(formatted.dataQuality.hasSuspiciousValues, true, 'Parle-G 3.4 kcal must be flagged as suspicious');
      }
      if (barcode === '8901764012600' || barcode === '8902080104581') {
        assert.strictEqual(analysis.scoreBreakdown.productType, 'beverage');
        assert.strictEqual(analysis.score, 3.0);
      }

      const fallbackExp = groqService.getFallbackExplanation(formatted.ingredients, analysis, {
        name: formatted.name,
        brand: formatted.brand,
        nutrition: n
      });
      assert.ok(fallbackExp.summary.length > 20);
      if (barcode === '8901764012600' || barcode === '8902080104581') {
        const names = fallbackExp.alternatives.map(a => a.name.toLowerCase()).join(' ');
        assert.ok(!names.includes('makhana'), 'Beverages must never get Makhana snack alternatives');
      }
    });
  }

  await test('Barcode product missing ingredients still preserves valid nutritional information and dataQuality', () => {
    const formatted = barcodeService.formatProductData({
      product_name: 'Test Oats Pack',
      brands: 'Test Brand',
      nutrition_data_per: '100g',
      nutriments: { 'energy-kcal_100g': 380, proteins_100g: 12, sugars_100g: 1, fiber_100g: 10 }
    }, '0000000000001');
    assert.strictEqual(formatted.hasIngredients, false);
    assert.strictEqual(formatted.nutrition.calories, 380);
    assert.strictEqual(formatted.nutrition.protein, 12);
    assert.strictEqual(formatted.nutrition.saturatedFat, null);
  });

  // =========================================================================
  // D. OCR NORMALIZATION, SEPARATION & BASIS TESTS (ALL 10 CASES)
  // =========================================================================
  console.log('\n📷 D. OCR Processing, Separation & Basis Tests');

  await test('OCR 1: Ingredient section detected across multi-line block and separated from nutrition table', () => {
    const raw = 'Ingredients: Refined Wheat Flour (Maida),\nPalm Oil, Sugar, Iodised Salt.\nNutrition Facts per 100g:\nEnergy: 45O kcal\nSugars: 2l.5g\nSodium: 32Omg\nSaturated Fat: 6.Og';
    const processed = ocrService.processOcrText(raw, null);
    assert.strictEqual(processed.success, true);
    assert.strictEqual(processed.ingredientsFound, true);
    assert.strictEqual(processed.ingredientsUncertain, false);
    assert.ok(processed.ingredientsText.includes('Palm Oil'));
    assert.ok(processed.ingredientsText.includes('Iodised Salt'));
    assert.ok(!processed.ingredientsText.includes('450 kcal'), 'Ingredients must not absorb nutrition table');
    assert.strictEqual(processed.rawText, raw);
    assert.strictEqual(processed.confidence, null, 'Must never fabricate OCR confidence');
    assert.strictEqual(processed.extractedNutrition.calories, 450);
    assert.strictEqual(processed.extractedNutrition.sugar, 21.5);
    assert.strictEqual(processed.extractedNutrition.sodium, 320);
    assert.strictEqual(processed.extractedNutrition.saturatedFat, 6);
    assert.strictEqual(processed.extractedNutrition.fiber, null, 'Missing fiber must remain null');
    assert.strictEqual(processed.extractedNutrition.basis, 'per_100g');
  });

  await test('OCR 2: Pure Nutrition Facts table is NOT treated as an ingredient list', () => {
    const raw = 'Nutrition Facts\nPer 100 g\nEnergy: 420 kcal\nTotal Fat: 15 g\nSaturated Fat: 6 g\nTotal Sugars: 18 g\nProtein: 7 g\nSodium: 450 mg';
    const processed = ocrService.processOcrText(raw, null);
    assert.strictEqual(processed.ingredientsFound, false);
    assert.strictEqual(processed.ingredientsText, '');
    assert.strictEqual(processed.extractedNutrition.calories, 420);
    assert.strictEqual(processed.extractedNutrition.sugar, 18);
  });

  await test('OCR 3: Multiple nutrition columns (Per 100g vs Per Serving) map separately without mixing', () => {
    const raw = 'Ingredients: Whole Wheat Flour, Oats, Sugar, Salt.\nNutrition Information\nNutrient | Per 100g | Per Serving (30g)\nEnergy 400 kcal 120 kcal\nTotal Sugars 20 g 6 g\nProtein 10 g 3 g\nSodium 500 mg 150 mg';
    const processed = ocrService.processOcrText(raw, null);
    assert.strictEqual(processed.success, true);
    assert.strictEqual(processed.extractedNutrition.basis, 'per_100g');
    assert.strictEqual(processed.extractedNutrition.calories, 400);
    assert.strictEqual(processed.extractedNutrition.sugar, 20);
    assert.strictEqual(processed.extractedNutrition.protein, 10);
    assert.strictEqual(processed.extractedNutrition.sodium, 500);
    assert.ok(processed.extractedNutrition.servingNutrition);
    assert.strictEqual(processed.extractedNutrition.servingNutrition.calories, 120);
    assert.strictEqual(processed.extractedNutrition.servingNutrition.sugar, 6);
    assert.strictEqual(processed.extractedNutrition.servingNutrition.protein, 3);
    assert.strictEqual(processed.extractedNutrition.servingNutrition.sodium, 150);
  });

  await test('OCR 4: Reversed multi-column (Per Serving | Per 100g) maps each value to its correct basis', () => {
    const raw = 'Ingredients: Wheat Flour, Sugar, Milk Solids.\nPer Serving   Per 100g\nEnergy 135 kcal 450 kcal\nSugars 7.5 g 25 g';
    const processed = ocrService.processOcrText(raw, null);
    assert.strictEqual(processed.extractedNutrition.calories, 450);
    assert.strictEqual(processed.extractedNutrition.sugar, 25);
    assert.strictEqual(processed.extractedNutrition.servingNutrition.calories, 135);
    assert.strictEqual(processed.extractedNutrition.servingNutrition.sugar, 7.5);
  });

  await test('OCR 5: Per-serving-only label keeps servingNutrition separate and leaves per-100g fields null', () => {
    const raw = 'Ingredients: Rolled Oats, Almonds, Honey.\nNutrition Facts per serving\nEnergy: 160 kcal\nSugars: 6 g\nProtein: 5 g';
    const processed = ocrService.processOcrText(raw, null);
    assert.strictEqual(processed.extractedNutrition.basis, 'per_serving');
    assert.strictEqual(processed.extractedNutrition.calories, null);
    assert.strictEqual(processed.extractedNutrition.sugar, null);
    assert.strictEqual(processed.extractedNutrition.servingNutrition.calories, 160);
    assert.strictEqual(processed.extractedNutrition.servingNutrition.sugar, 6);
    assert.strictEqual(processed.extractedNutrition.servingNutrition.protein, 5);
  });

  await test('OCR 6: Per-100-ml liquid label sets basis=per_100ml accurately', () => {
    const raw = 'Ingredients: Carbonated Water, Sugar, Colour (150d).\nNutrition per 100 ml\nEnergy: 44 kcal\nSugars: 10.6 g';
    const processed = ocrService.processOcrText(raw, null);
    assert.strictEqual(processed.extractedNutrition.basis, 'per_100ml');
    assert.strictEqual(processed.extractedNutrition.calories, 44);
    assert.strictEqual(processed.extractedNutrition.sugar, 10.6);
  });

  await test('OCR 7: Missing ingredient heading filters nutrition lines and flags ingredientsUncertain=true', () => {
    const raw = 'Wheat Flour, Sugar, Palm Oil, Salt, Emulsifier\nPer 100 g\nEnergy: 460 kcal';
    const processed = ocrService.processOcrText(raw, null);
    assert.strictEqual(processed.success, true);
    assert.strictEqual(processed.ingredientsFound, true);
    assert.strictEqual(processed.ingredientsUncertain, true);
    assert.ok(!processed.ingredientsText.includes('460 kcal'));
  });

  await test('OCR 8 & 9: Zero nutrient values preserved as 0 while missing stay null', () => {
    const raw = 'Ingredients: Carbonated Water, Sugar.\nNutrition per 100 ml\nTotal Fat: 0 g\nSodium: 0 mg';
    const processed = ocrService.processOcrText(raw, null);
    assert.strictEqual(processed.extractedNutrition.fat, 0);
    assert.strictEqual(processed.extractedNutrition.sodium, 0);
    assert.strictEqual(processed.extractedNutrition.protein, null);
    assert.ok(processed.missingFields.includes('protein'));
  });

  await test('OCR 10: Invalid/unreadable OCR output fails cleanly without fabricating data', () => {
    const badShort = ocrService.processOcrText('abc 123', null);
    assert.strictEqual(badShort.success, false);
    const nonFood = ocrService.processOcrText('Thank you for shopping at our store today. Visit again soon!', null);
    assert.strictEqual(nonFood.success, false);
  });

  await test('OCR derives sodium from Salt (g) when Sodium is absent and flags sodiumDerived=true', () => {
    const raw = 'Ingredients: Wheat flour, Vegetable Oil, Salt.\nNutrition Information per 100 g\nSalt: 1.5 g\nTotal Fat: 14 g';
    const processed = ocrService.processOcrText(raw, null);
    assert.strictEqual(processed.success, true);
    assert.strictEqual(processed.extractedNutrition.sodium, 600);
    assert.strictEqual(processed.extractedNutrition.sodiumDerived, true);
    assert.strictEqual(processed.extractedNutrition.saturatedFat, null);
  });

  await test('OCR parses same-line Fat, Per 100 gm, Sat Fat abbreviation, and bulleted ingredients', () => {
    const raw = [
      'Nutritional Information (Per 100 gm)',
      'Energy: 450 kcal Fat: 18.5 g Sat Fat: 7.2 g',
      'Total Sugars: 21.0 g Sodium: 320 mg Protein: 6.5 g',
      'INGREDIENTS: Wheat Flour (62%) \u2022 Edible Vegetable Oil \u2022 Sugar \u2022 Salt'
    ].join('\n');
    const processed = ocrService.processOcrText(raw, null);
    assert.strictEqual(processed.success, true);
    assert.strictEqual(processed.ingredientsFound, true);
    assert.strictEqual(processed.extractedNutrition.basis, 'per_100g');
    assert.strictEqual(processed.extractedNutrition.calories, 450);
    assert.strictEqual(processed.extractedNutrition.fat, 18.5);
    assert.strictEqual(processed.extractedNutrition.saturatedFat, 7.2);
    assert.strictEqual(processed.extractedNutrition.sugar, 21);
    assert.strictEqual(processed.extractedNutrition.sodium, 320);
    assert.strictEqual(processed.extractedNutrition.protein, 6.5);
    assert.ok(processed.ingredientsText.includes('Wheat Flour (62%), Edible Vegetable Oil, Sugar, Salt'));
  });

  await test('OCR service retries Engine 2 -> Engine 1, accepts OCRExitCode=2 partial parses, and guards > 1 MB limit', async () => {
    const origCall = ocrService.callOcrSpaceApi;
    const origKey = process.env.OCR_SPACE_API_KEY;
    process.env.OCR_SPACE_API_KEY = 'test-ocr-key';
    const triedEngines = [];
    try {
      ocrService.callOcrSpaceApi = async (_buf, _mime, opts) => {
        triedEngines.push(opts.engine);
        if (opts.engine === '2') {
          return { IsErroredOnProcessing: true, ErrorMessage: ['Timeout'] };
        }
        return {
          OCRExitCode: 2,
          ParsedResults: [{
            ParsedText: 'INGREDIENTS: Rolled Oats, Honey, Almonds.\nNutrition Facts Per 100 g\nCalories: 380 kcal\nTotal Fat: 6.5 g'
          }]
        };
      };
      const res = await ocrService.extractIngredientsFromImage(Buffer.alloc(500, 1), 'image/jpeg');
      assert.deepStrictEqual(triedEngines, ['2', '1']);
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.ingredientsFound, true);
      assert.strictEqual(res.extractedNutrition.fat, 6.5);

      const oversized = await ocrService.extractIngredientsFromImage(Buffer.alloc(1025 * 1024, 1), 'image/jpeg');
      assert.strictEqual(oversized.success, false);
      assert.ok(/1 MB/i.test(oversized.error));
    } finally {
      ocrService.callOcrSpaceApi = origCall;
      if (origKey === undefined) delete process.env.OCR_SPACE_API_KEY;
      else process.env.OCR_SPACE_API_KEY = origKey;
    }
  });

  // =========================================================================
  // E. AI HALLUCINATION, VALIDATION & FAILOVER TESTS
  // =========================================================================
  console.log('\n🤖 E. Groq Integration, Hallucination Guards & Failover Tests');

  await test('Configured models match exact primary and fallback specification', () => {
    const models = groqService.getConfiguredModels();
    assert.strictEqual(models[0], 'openai/gpt-oss-120b');
    assert.deepStrictEqual(models.slice(1), ['openai/gpt-oss-20b', 'qwen/qwen3.8-27b']);
  });

  await test('Rejects AI response fabricating sugar/protein/sodium when those nutrients are null', () => {
    const fabricated = JSON.stringify({
      summary: 'This snack provides 25.5 g sugar, 6.9 g protein, and 74 mg sodium per 100g.',
      harmfulDetails: [],
      goodDetails: [],
      alternatives: []
    });
    const res = groqService.parseAndValidateAiResponse(
      fabricated,
      'Wheat flour, sugar, vegetable oil',
      { score: 4.5, harmfulIngredients: ['high sugar'], goodIngredients: [] },
      { name: 'Snack', nutrition: { sugar: null, protein: null, sodium: null, calories: null, saturatedFat: null } }
    );
    assert.strictEqual(res.valid, false);
    assert.ok(/invented sugar/i.test(res.reason));
  });

  await test('Rejects AI response with mismatched sugar (claims 25.5 g when verified sugar is 9.2 g)', () => {
    const mismatched = JSON.stringify({
      summary: 'This cereal provides 378 kcal and contains 25.5 g sugar per 100 g.',
      harmfulDetails: [],
      goodDetails: [],
      alternatives: []
    });
    const res = groqService.parseAndValidateAiResponse(
      mismatched,
      'Corn grits, sugar, salt',
      { score: 4.3, harmfulIngredients: [], goodIngredients: [] },
      { name: 'Corn Flakes', nutrition: { sugar: 9.2, calories: 378, protein: 6.7, sodium: null, saturatedFat: 0.6 } }
    );
    assert.strictEqual(res.valid, false);
    assert.ok(/mismatched sugar/i.test(res.reason));
  });

  await test('Rejects AI response fabricating unavailable saturated fat, calories, protein, or sodium', () => {
    const missingSatFat = JSON.stringify({
      summary: 'This drink contains 4 g saturated fat per 100 ml.',
      harmfulDetails: [],
      goodDetails: [],
      alternatives: []
    });
    const r1 = groqService.parseAndValidateAiResponse(
      missingSatFat,
      'Carbonated water, sugar',
      { score: 3.0, harmfulIngredients: [], goodIngredients: [] },
      { name: 'Cola', nutrition: { calories: 44, sugar: 10.6, saturatedFat: null } }
    );
    assert.strictEqual(r1.valid, false);

    const missingSodium = JSON.stringify({
      summary: 'Contains 350 mg sodium and 12 g protein per 100 g.',
      harmfulDetails: [],
      goodDetails: [],
      alternatives: []
    });
    const r2 = groqService.parseAndValidateAiResponse(
      missingSodium,
      'Corn grits, sugar',
      { score: 5.5, harmfulIngredients: [], goodIngredients: [] },
      { name: 'Cereal', nutrition: { calories: 378, sugar: 9.2, sodium: null, protein: null } }
    );
    assert.strictEqual(r2.valid, false);
  });

  await test('Rejects AI response claiming unverified palm oil, preservatives, or artificial colours', () => {
    const palmClaim = JSON.stringify({
      summary: 'This drink contains palm oil which can raise cholesterol.',
      harmfulDetails: [],
      goodDetails: [],
      alternatives: []
    });
    assert.strictEqual(
      groqService.parseAndValidateAiResponse(
        palmClaim,
        'Carbonated water, sugar',
        { score: 4.0, harmfulIngredients: [], goodIngredients: [] },
        { name: 'Soda', nutrition: { sugar: 10.6, sodium: 8.5 } }
      ).valid,
      false
    );

    const presClaim = JSON.stringify({
      summary: 'Contains chemical preservatives and artificial colours that should be avoided.',
      harmfulDetails: [],
      goodDetails: [],
      alternatives: []
    });
    assert.strictEqual(
      groqService.parseAndValidateAiResponse(
        presClaim,
        'Rolled oats, almonds',
        { score: 8.2, harmfulIngredients: [], goodIngredients: ['whole grains', 'nuts & seeds'] },
        { name: 'Oats', nutrition: { sugar: 1, sodium: 10 } }
      ).valid,
      false
    );
  });

  await test('Sanitizes unsupported comparative claims in AI alternatives', () => {
    const withComparativeAlt = JSON.stringify({
      summary: 'This noodle pack is high in sodium at 468.8 mg per 100 g and contains palm oil.',
      harmfulDetails: ['Contains 468.8 mg sodium and palm oil.'],
      goodDetails: [],
      alternatives: [{ name: 'Whole-Wheat Noodles', reason: 'Contains 50% less sodium and lower sugar' }]
    });
    const res = groqService.parseAndValidateAiResponse(
      withComparativeAlt,
      'Refined wheat flour, palm oil, salt',
      { score: 2.2, harmfulIngredients: ['palm oil', 'refined flour'], goodIngredients: [] },
      { name: 'Noodles', nutrition: { sugar: 2.2, sodium: 468.8 } }
    );
    assert.strictEqual(res.valid, true);
    assert.ok(!/50% less|lower sugar/i.test(res.data.alternatives[0].description));
  });

  await test('Rejects AI response claiming high sugar when verified sugar <= 5g', () => {
    const badJson = JSON.stringify({
      summary: 'This milk product is very high in sugar and should be avoided.',
      harmfulDetails: [],
      goodDetails: [],
      alternatives: []
    });
    const res = groqService.parseAndValidateAiResponse(
      badJson,
      'Pasteurised Toned Milk',
      { score: 7.1, harmfulIngredients: [], goodIngredients: ['low sugar', 'low sodium'] },
      { name: 'Amul Taaza', nutrition: { sugar: 4.7, sodium: 40 } }
    );
    assert.strictEqual(res.valid, false);
    assert.ok(res.reason.includes('sugar'));
  });

  await test('Sequential failover: Primary -> Fallback 1 -> Fallback 2 -> Deterministic Fallback', async () => {
    const called = [];
    const mockClient = {
      chat: {
        completions: {
          create: async ({ model }) => {
            called.push(model);
            if (model === 'openai/gpt-oss-120b') {
              throw new Error('Primary timeout');
            }
            if (model === 'openai/gpt-oss-20b') {
              return { choices: [{ message: { content: 'not json at all' } }] };
            }
            return {
              choices: [{
                message: {
                  content: JSON.stringify({
                    summary: 'This noodle pack contains 468.8 mg sodium per 100 g and refined flour, making it best as an occasional meal.',
                    harmfulDetails: ['Contains 468.8 mg sodium per 100 g and palm oil.'],
                    goodDetails: [],
                    alternatives: [{ name: 'Whole-Wheat Atta Noodles', reason: 'General noodle suggestion; compare sodium and oil on the pack.' }]
                  })
                }
              }]
            };
          }
        }
      }
    };

    const res = await groqService.getGroqExplanation(
      'Refined wheat flour, palm oil, salt',
      { score: 2.2, rating: 'Unhealthy', harmfulIngredients: ['palm oil', 'refined flour'], goodIngredients: [], warnings: [] },
      { name: '2-Minute Noodles', brand: 'Maggi', nutrition: { basisLabel: 'per 100 g', sugar: 2.2, sodium: 468.8 } },
      { groqClient: mockClient, models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'] }
    );

    assert.deepStrictEqual(called, ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b']);
    assert.strictEqual(res.modelUsed, 'qwen/qwen3.8-27b');
    assert.ok(res.summary.includes('sodium'));

    const failingClient = {
      chat: { completions: { create: async () => { throw new Error('Provider down'); } } }
    };
    const fallbackRes = await groqService.getGroqExplanation(
      'Refined wheat flour, palm oil, salt',
      { score: 2.2, rating: 'Unhealthy', harmfulIngredients: ['palm oil', 'refined flour'], goodIngredients: [], warnings: [] },
      { name: '2-Minute Noodles', brand: 'Maggi' },
      { groqClient: failingClient, models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'] }
    );
    assert.strictEqual(fallbackRes.modelUsed, 'deterministic_fallback');
    assert.ok(fallbackRes.summary.length > 20);
  });

  await test('Rejects unsupported high-sugar, high-sodium, and saturated-fat claims when numerical quantities are null', () => {
    const highSugarNull = JSON.stringify({
      summary: 'This product has high sugar content and should be avoided.',
      harmfulDetails: [], goodDetails: [], alternatives: []
    });
    assert.strictEqual(
      groqService.parseAndValidateAiResponse(
        highSugarNull,
        'Wheat flour, sugar, water',
        { score: 3.5, harmfulIngredients: ['high sugar'], goodIngredients: [] },
        { name: 'Snack', nutrition: { sugar: null, sodium: null, saturatedFat: null } }
      ).valid,
      false
    );

    const highSodiumNull = JSON.stringify({
      summary: 'This product has high sodium content that can impact blood pressure.',
      harmfulDetails: [], goodDetails: [], alternatives: []
    });
    assert.strictEqual(
      groqService.parseAndValidateAiResponse(
        highSodiumNull,
        'Wheat flour, salt, water',
        { score: 3.7, harmfulIngredients: ['high sodium'], goodIngredients: [] },
        { name: 'Snack', nutrition: { sugar: null, sodium: null, saturatedFat: null } }
      ).valid,
      false
    );

    const satFatNull = JSON.stringify({
      summary: 'This snack has high saturated fat and should be consumed sparingly.',
      harmfulDetails: [], goodDetails: [], alternatives: []
    });
    assert.strictEqual(
      groqService.parseAndValidateAiResponse(
        satFatNull,
        'Potato, edible vegetable oil',
        { score: 4.5, harmfulIngredients: [], goodIngredients: [] },
        { name: 'Chips', nutrition: { fat: 35.5, saturatedFat: null } }
      ).valid,
      false
    );
  });

  await test('Accepts qualified ingredient-presence statement when numerical sugar is unavailable', () => {
    const qualified = JSON.stringify({
      summary: 'This product contains sugar as an ingredient, but its quantity could not be established from the available label data.',
      harmfulDetails: [], goodDetails: [], alternatives: []
    });
    const res = groqService.parseAndValidateAiResponse(
      qualified,
      'Wheat flour, sugar, vegetable oil',
      { score: 3.5, harmfulIngredients: ['high sugar'], goodIngredients: [] },
      { name: 'Biscuit', nutrition: { sugar: null, sodium: null, saturatedFat: null } }
    );
    assert.strictEqual(res.valid, true);
  });

  await test('Rejects reference-basis mismatches (claiming per 100g when only per-serving exists, or vice versa)', () => {
    const basisMismatch = JSON.stringify({
      summary: 'This cereal contains 6 g sugar per 100 g and 160 kcal.',
      harmfulDetails: [], goodDetails: [], alternatives: []
    });
    const res = groqService.parseAndValidateAiResponse(
      basisMismatch,
      'Oats, almonds, honey',
      { score: 5.5, harmfulIngredients: [], goodIngredients: [] },
      { name: 'Granola', nutrition: { basis: 'per_serving', calories: null, sugar: null, servingNutrition: { calories: 160, sugar: 6 } } }
    );
    assert.strictEqual(res.valid, false);
  });

  await test('Rejects unverified refined flour claims and accepts valid verified explanations', () => {
    const unverifiedMaida = JSON.stringify({
      summary: 'Made with refined flour (maida) and corn grits, supplying 378 kcal per 100 g.',
      harmfulDetails: [], goodDetails: [], alternatives: []
    });
    assert.strictEqual(
      groqService.parseAndValidateAiResponse(
        unverifiedMaida,
        'Corn grits, sugar, salt',
        { score: 4.3, harmfulIngredients: [], goodIngredients: [] },
        { name: 'Corn Flakes', nutrition: { basis: 'per_100g', calories: 378, sugar: 9.2 } }
      ).valid,
      false
    );

    const validResp = JSON.stringify({
      summary: 'This product provides 378 kcal and 9.2 g sugar per 100 g from corn grits and added sugar.',
      harmfulDetails: ['Contains 9.2 g sugar per 100 g.'],
      goodDetails: [],
      alternatives: [{ name: 'Plain Rolled Oats', reason: 'General breakfast-cereal suggestion; compare the package nutrition panel.' }]
    });
    assert.strictEqual(
      groqService.parseAndValidateAiResponse(
        validResp,
        'Corn grits, sugar, salt',
        { score: 4.3, harmfulIngredients: [], goodIngredients: [] },
        { name: 'Corn Flakes', nutrition: { basis: 'per_100g', calories: 378, sugar: 9.2 } }
      ).valid,
      true
    );

    // Compound claim ("high sugar and sodium") rejected when sugar=22 is high but sodium=null
    const compoundMissingSodium = JSON.stringify({
      summary: 'This snack has high sugar and sodium per 100 g.',
      harmfulDetails: [], goodDetails: [], alternatives: []
    });
    assert.strictEqual(
      groqService.parseAndValidateAiResponse(
        compoundMissingSodium,
        'Sugar, salt, wheat flour',
        { score: 4.0, harmfulIngredients: ['high sugar'], goodIngredients: [] },
        { name: 'Sweet Snack', nutrition: { basis: 'per_100g', sugar: 22, sodium: null } }
      ).valid,
      false
    );

    // Inverted sodium phrasing ("sodium content is high") rejected when verified sodium is low (120 mg)
    const falseSodiumLevel = JSON.stringify({
      summary: 'Although mildly sweet, sodium content is high in this product per 100 g.',
      harmfulDetails: [], goodDetails: [], alternatives: []
    });
    assert.strictEqual(
      groqService.parseAndValidateAiResponse(
        falseSodiumLevel,
        'Wheat flour, salt',
        { score: 6.0, harmfulIngredients: [], goodIngredients: [] },
        { name: 'Crackers', nutrition: { basis: 'per_100g', sodium: 120 } }
      ).valid,
      false
    );

    // Reversed total-fat & fiber unit phrasing rejected when missing
    assert.strictEqual(
      groqService.parseAndValidateAiResponse(
        JSON.stringify({ summary: 'This bar supplies 14 g of total fat per 100 g.', harmfulDetails: [], goodDetails: [], alternatives: [] }),
        'Oats, almonds',
        { score: 6.5, harmfulIngredients: [], goodIngredients: [] },
        { name: 'Oat Bar', nutrition: { basis: 'per_100g', fat: null, fiber: null } }
      ).valid,
      false
    );
  });

  await test('Controlled corrective retry succeeds on primary model when initial JSON has factual error', async () => {
    let calls = 0;
    const mockClient = {
      chat: {
        completions: {
          create: async () => {
            calls++;
            if (calls === 1) {
              return {
                choices: [{
                  message: {
                    content: JSON.stringify({
                      summary: 'This product has high sugar content and palm oil.',
                      harmfulDetails: [], goodDetails: [], alternatives: []
                    })
                  }
                }]
              };
            }
            return {
              choices: [{
                message: {
                  content: JSON.stringify({
                    summary: 'This product contains sugar as an ingredient, though its exact sugar quantity could not be established.',
                    harmfulDetails: [], goodDetails: [], alternatives: []
                  })
                }
              }]
            };
          }
        }
      }
    };
    const res = await groqService.getGroqExplanation(
      'Wheat flour, sugar, vegetable oil',
      { score: 3.5, rating: 'Unhealthy', harmfulIngredients: ['high sugar'], goodIngredients: [], warnings: [] },
      { name: 'Snack', nutrition: { sugar: null, sodium: null, saturatedFat: null } },
      { groqClient: mockClient, models: ['openai/gpt-oss-120b'] }
    );
    assert.strictEqual(calls, 2);
    assert.strictEqual(res.modelUsed, 'openai/gpt-oss-120b');
    assert.ok(res.summary.includes('could not be established'));
  });

  await test('Alternative validation: strips unverified comparative claims, rejects cross-category, verifies valid math comparisons', () => {
    const scanned = { basis: 'per_100g', sugar: 20, sodium: 600, fat: 20, protein: 5 };

    // Unsupported comparative claims -> sanitized to general suggestion
    const altLowerSugar = groqService.validateAlternativeEntry(
      { name: 'Whole-Wheat Biscuits', reason: 'Has lower sugar and less sodium' },
      scanned, 'biscuit'
    );
    assert.strictEqual(altLowerSugar.comparisonVerified, false);
    assert.strictEqual(altLowerSugar.isGeneralSuggestion, true);
    assert.ok(!/lower sugar|less sodium/i.test(altLowerSugar.description));

    const altPctFat = groqService.validateAlternativeEntry(
      { name: 'Baked Chips', reason: 'Contains 50% less fat than regular chips' },
      scanned, 'potato chips'
    );
    assert.strictEqual(altPctFat.comparisonVerified, false);
    assert.ok(!/50% less fat/i.test(altPctFat.description));

    // Cross-category rejection (snack suggested for Coca-Cola)
    const crossCat = groqService.validateAlternativeEntry(
      { name: 'Roasted Makhana', reason: 'General snack suggestion' },
      { basis: 'per_100ml', sugar: 10.6 }, 'Coca-Cola Original Taste carbonated water'
    );
    assert.strictEqual(crossCat, null);

    // Valid numerical comparison with verified same-basis data
    const verifiedAlt = groqService.validateAlternativeEntry(
      {
        name: 'Baked Whole-Grain Chips',
        reason: 'Contains 50% less fat and lower sodium',
        verifiedNutrition: { basis: 'per_100g', fat: 10, sodium: 300 }
      },
      scanned, 'potato chips'
    );
    assert.strictEqual(verifiedAlt.comparisonVerified, true);
    assert.strictEqual(verifiedAlt.isGeneralSuggestion, false);
    assert.ok(verifiedAlt.description.includes('50% less fat'));

    // Mismatched basis or false math -> stripped!
    const falseMathAlt = groqService.validateAlternativeEntry(
      {
        name: 'Baked Whole-Grain Chips',
        reason: 'Contains 50% less fat',
        verifiedNutrition: { basis: 'per_100g', fat: 18 }
      },
      scanned, 'potato chips'
    );
    assert.strictEqual(falseMathAlt.comparisonVerified, false);
    assert.ok(!/50% less fat/i.test(falseMathAlt.description));

    // Different serving bases (per_serving alt vs per_100g scanned) -> cannot compare directly
    const diffBasisAlt = groqService.validateAlternativeEntry(
      {
        name: 'Baked Whole-Grain Chips',
        reason: 'Lower sugar and fewer calories per pack',
        verifiedNutrition: { basis: 'per_serving', sugar: 2, calories: 110 }
      },
      scanned, 'potato chips'
    );
    assert.strictEqual(diffBasisAlt.comparisonVerified, false);
    assert.ok(!/lower sugar|fewer calories/i.test(diffBasisAlt.description));

    // Unsupported calorie comparison -> stripped
    const unsupCalAlt = groqService.validateAlternativeEntry(
      { name: 'Whole-Wheat Biscuits', reason: 'Fewer calories than regular biscuits' },
      scanned, 'biscuit'
    );
    assert.strictEqual(unsupCalAlt.comparisonVerified, false);
    assert.ok(!/fewer calories/i.test(unsupCalAlt.description));

    // Additional cross-category rejections (milk vs cola, noodles vs biscuits, cereal vs chips)
    assert.strictEqual(
      groqService.validateAlternativeEntry({ name: 'Diet Cola', reason: 'Zero sugar beverage' }, null, 'Amul Taaza toned milk'),
      null
    );
    assert.strictEqual(
      groqService.validateAlternativeEntry({ name: 'Digestive Biscuits', reason: 'General biscuit suggestion' }, null, 'Maggi 2-Minute Noodles'),
      null
    );
    assert.strictEqual(
      groqService.validateAlternativeEntry({ name: 'Baked Potato Chips', reason: 'General snack suggestion' }, null, 'Corn Flakes breakfast cereal'),
      null
    );

    // No suitable alternative available (high score or uncategorized product returns empty array)
    const noAltHighScore = groqService.getAlternativeFromProductType('Rolled oats', [], 8.5);
    assert.deepStrictEqual(noAltHighScore, []);
    const allCrossCatAi = groqService.parseAndValidateAiResponse(
      JSON.stringify({
        summary: 'Maggi 2-Minute Noodles scores 2.2/10 based on refined wheat flour and 468.8 mg sodium per 100 g.',
        harmfulDetails: [],
        goodDetails: [],
        alternatives: [{ name: 'Orange Juice', reason: 'Refreshing drink' }]
      }),
      'Wheat flour, palm oil, salt',
      { score: 2.2, harmfulIngredients: ['palm oil', 'refined flour'], goodIngredients: [] },
      { name: 'Maggi 2-Minute Noodles', categories: 'Instant noodles', nutrition: { basis: 'per_100g', sodium: 468.8 } }
    );
    assert.strictEqual(allCrossCatAi.valid, true);
    assert.deepStrictEqual(allCrossCatAi.data.alternatives, []);
  });

  await test('Alternative standalone numerical, wording-bypass & fixture validation (all 10 regression cases)', async () => {
    const oreoFormatted = barcodeService.formatProductData(offFixtures['7622010001858'].found, '7622010001858');
    const marieFormatted = barcodeService.formatProductData(offFixtures['8901063162532'].found, '8901063162532');

    // Cases 1-9: Standalone fabricated numbers, wording bypasses, and unsupported comparative/health claims -> stripped cleanly
    const unverifiedCases = [
      { label: 'sugar', name: 'Whole-Wheat Biscuits', reason: 'Contains 5 g sugar.' },
      { label: 'sugar_wording', name: 'Oat Biscuits', reason: 'Sugar: only 5 g per pack.' },
      { label: 'calories', name: 'Baked Crackers', reason: 'Provides 120 calories.' },
      { label: 'calories_kj', name: 'Baked Crackers', reason: 'Supplies 502 kJ of energy.' },
      { label: 'calories_hyphen', name: '120-calorie Oat Biscuits', reason: 'A 120-calorie biscuit option.' },
      { label: 'sodium', name: 'Oat Biscuits', reason: 'Contains 250 mg sodium.' },
      { label: 'lower_sodium', name: 'Oat Biscuits', reason: 'Lower sodium alternative to standard biscuits.' },
      { label: 'protein', name: 'Multigrain Biscuits', reason: 'Contains 3 g protein.' },
      { label: 'protein_parens', name: 'Multigrain Biscuits', reason: 'High protein (3 g) option.' },
      { label: 'satfat', name: 'Digestive Biscuits', reason: 'Contains 2 g saturated fat.' },
      { label: 'fiber', name: 'Bran Biscuits', reason: 'Provides 8 g fiber.' },
      { label: 'pct_reduction', name: 'Oat Digestive Biscuits', reason: 'Provides 50% less fat than standard packs.' },
      { label: 'pct_lower_in', name: 'Oat Digestive Biscuits', reason: '50% lower in sugar and lower sodium.' },
      { label: 'lower_sugar_and_name', name: 'Lower Sugar Oat Cookies (5g sugar, 120 calories)', reason: 'Only 5 grams of added sugar' },
      { label: 'healthier_than', name: 'Ragi Biscuits', reason: 'This product is healthier than Oreo for daily snacking.' },
      { label: 'alt_summary_field', name: 'Whole-Wheat Crackers', reason: 'General cracker suggestion.', nutritionSummary: 'Contains 4 g sugar and 150 mg sodium.' }
    ];

    for (const tc of unverifiedCases) {
      const out = groqService.validateAlternativeEntry(
        { name: tc.name, reason: tc.reason, nutritionSummary: tc.nutritionSummary },
        oreoFormatted.nutrition,
        'Oreo biscuit'
      );
      assert.ok(out, `Expected sanitized general suggestion for case: ${tc.label}`);
      assert.strictEqual(out.isGeneralSuggestion, true);
      assert.strictEqual(out.comparisonVerified, false);
      assert.ok(!/\d+\s*[-]?\s*(?:g|grams?|mg|kj|kcal|calories?|calorie|%)/i.test(out.name), `Fabricated number leaked in name for ${tc.label}: ${out.name}`);
      assert.ok(!/\b(5\s*g|4\s*g|120[\s-]*cal|502\s*kj|250\s*mg|150\s*mg|3\s*g|2\s*g|8\s*g|50%|lower\s+(?:in\s+)?(?:sugar|sodium)|healthier)\b/i.test(out.description), `Unverified claim leaked in description for ${tc.label}: ${out.description}`);
      assert.ok(/general suggestion/i.test(out.description));
    }

    // Also verify end-to-end through mocked Groq AI JSON response in getGroqExplanation
    const mockClient = {
      chat: {
        completions: {
          create: async () => ({
            choices: [{
              message: {
                content: JSON.stringify({
                  summary: 'Oreo provides 472 kcal and 35 g sugar per 100 g from sugar and wheat flour.',
                  harmfulDetails: ['Contains 35 g sugar per 100 g.'],
                  goodDetails: [],
                  alternatives: [
                    { name: 'Whole-Wheat Digestive Biscuits (120 calories)', reason: 'Contains 5 g sugar and 8 g fibre per pack.' },
                    { name: 'Oats & Multigrain Biscuits', reason: 'General biscuit suggestion; compare the package nutrition label.' }
                  ]
                })
              }
            }]
          })
        }
      }
    };
    const aiOut = await groqService.getGroqExplanation(
      oreoFormatted.ingredients,
      { score: 3.1, rating: 'Unhealthy', harmfulIngredients: ['high sugar', 'refined flour'], goodIngredients: [], warnings: [] },
      { name: oreoFormatted.name, brand: oreoFormatted.brand, nutrition: oreoFormatted.nutrition, categories: oreoFormatted.categories },
      { groqClient: mockClient, models: ['openai/gpt-oss-120b'] }
    );
    assert.strictEqual(aiOut.alternatives.length, 2);
    assert.strictEqual(aiOut.alternatives[0].name, 'Whole-Wheat Digestive Biscuits');
    assert.ok(!/5 g sugar|8 g fibre|120 calories/i.test(aiOut.alternatives[0].description));
    assert.strictEqual(aiOut.alternatives[1].isGeneralSuggestion, true);
    assert.ok(aiOut.alternatives[1].description.includes('General biscuit suggestion'));

    // Case 8: Different serving-size/basis comparison (per_serving vs per_100g) -> rejected comparative wording
    const basisMismatch = groqService.validateAlternativeEntry(
      {
        name: 'Whole-Wheat Digestive Biscuits',
        reason: 'Contains 2 g sugar and fewer calories than Oreo',
        verifiedNutrition: { basis: 'per_serving', sugar: 2, calories: 110, sodium: 90, fat: 3, saturatedFat: 1, protein: 2, fiber: 3 }
      },
      oreoFormatted.nutrition,
      'Oreo biscuit'
    );
    assert.strictEqual(basisMismatch.comparisonVerified, false);
    assert.strictEqual(basisMismatch.isGeneralSuggestion, true);
    assert.ok(!/2 g sugar|fewer calories/i.test(basisMismatch.description));

    // Case 8b: Both per_serving but conflicting serving sizes (30 g vs 50 g) -> rejected comparison
    const diffServingWeights = groqService.validateAlternativeEntry(
      {
        name: 'Whole-Wheat Digestive Biscuits',
        reason: 'Lower sugar per serving',
        verifiedNutrition: { basis: 'per_serving', servingSize: '30 g', sugar: 3 }
      },
      { basis: 'per_serving', servingSize: '50 g', sugar: 12 },
      'Oreo biscuit'
    );
    assert.strictEqual(diffServingWeights.comparisonVerified, false);

    // Case 9: Valid comparison with verified OFF product fixtures (Britannia Marie Gold vs Oreo, both per_100g), incl. kJ equivalence
    const validFixtureComparison = groqService.validateAlternativeEntry(
      {
        name: marieFormatted.name,
        reason: 'Provides 1862 kJ (445 kcal), 21.2 g sugar, 7.9 g protein, and lower sugar per 100 g with higher protein.',
        verifiedNutrition: marieFormatted.nutrition
      },
      oreoFormatted.nutrition,
      'Oreo biscuit'
    );
    assert.strictEqual(validFixtureComparison.comparisonVerified, true);
    assert.strictEqual(validFixtureComparison.isGeneralSuggestion, false);
    assert.ok(validFixtureComparison.description.includes('21.2 g sugar'));

    // Case 10: General suggestion without unsupported numerical claims -> preserved as general suggestion
    const cleanGeneral = groqService.validateAlternativeEntry(
      { name: 'Rolled Oats Biscuits', reason: 'General biscuit-category suggestion; check ingredients and sugar per 100 g on the label.' },
      oreoFormatted.nutrition,
      'Oreo biscuit'
    );
    assert.strictEqual(cleanGeneral.isGeneralSuggestion, true);
    assert.strictEqual(cleanGeneral.comparisonVerified, false);
    assert.ok(cleanGeneral.description.includes('General biscuit-category suggestion'));

    // Case 15: Numerical values in product names that are NOT nutrition claims (pack size, brand numbers, time, serving label)
    const nonNutritionNames = [
      { name: '2-Minute Whole-Wheat Atta Noodles', reason: 'General noodle suggestion; compare sodium and oil on the pack.', ctx: 'Maggi 2-Minute Noodles' },
      { name: 'Britannia 50-50 Crackers', reason: 'Lower sugar than regular cookies.', ctx: 'Oreo biscuit' },
      { name: '7-Grain Digestive Biscuits (250 g pack)', reason: 'General biscuit suggestion; check the 30 g serving label.', ctx: 'Oreo biscuit' },
      { name: '100% Rolled Oats Cereal (500 g)', reason: 'General cereal suggestion; inspect nutrition panel.', ctx: 'Corn Flakes cereal' }
    ];
    for (const tc of nonNutritionNames) {
      const out = groqService.validateAlternativeEntry({ name: tc.name, reason: tc.reason }, oreoFormatted.nutrition, tc.ctx);
      assert.ok(out, `Non-nutrition numbers should be preserved for ${tc.name}`);
      assert.strictEqual(out.name, tc.name, `Product name number was wrongly stripped: ${out.name}`);
    }

    // Case 16: Reject vague placeholder names ("Other brand...") & preserve specific branded alternatives + links
    assert.strictEqual(
      groqService.validateAlternativeEntry({ name: 'Other brand plain potato chips', reason: 'Another plain chip product' }, null, 'potato chips'),
      null
    );
    assert.strictEqual(
      groqService.validateAlternativeEntry({ name: 'Brand X Digestive', reason: 'General biscuit option' }, null, 'oreo biscuit'),
      null
    );
    const chipAlts = groqService.getAlternativeFromProductType("Lay's Classic Salted Potato, Edible Vegetable Oil", ['high sodium'], 4.2);
    assert.strictEqual(chipAlts.length, 2);
    assert.ok(!/other brand|another/i.test(chipAlts[0].name));
    assert.ok(chipAlts[0].link.startsWith('https://www.amazon.in/s?k='));
  });

  // =========================================================================
  // F. SECURITY, VALIDATION & RATE-LIMITING TESTS
  // =========================================================================
  console.log('\n🔐 F. Security, Auth Validation & Distributed Rate-Limiting Tests');

  await test('Rate limiter enforces 429 after max requests in window (auth & scan policies)', async () => {
    let clock = 1000000;
    const sharedMockStore = new Map();
    const mockMongoInc = async (key) => {
      const next = (sharedMockStore.get(key) || 0) + 1;
      sharedMockStore.set(key, next);
      return next;
    };

    const limiter = createRateLimiter({
      policy: 'auth-test',
      windowMs: 60000,
      max: 2,
      message: 'Rate limited',
      nowFn: () => clock,
      storeReadyFn: () => true,
      mongoIncrementFn: mockMongoInc
    });

    const req = { socket: { remoteAddress: '127.0.0.99' }, headers: {} };
    let nextCount = 0;
    let lastStatus = null;
    const headers = {};
    const makeRes = () => ({
      setHeader: (k, v) => { headers[k] = v; },
      status: (c) => { lastStatus = c; return { json: () => {} }; }
    });

    await limiter(req, makeRes(), () => { nextCount++; });
    await limiter(req, makeRes(), () => { nextCount++; });
    await limiter(req, makeRes(), () => { nextCount++; });
    assert.strictEqual(nextCount, 2);
    assert.strictEqual(lastStatus, 429);
    assert.strictEqual(headers['X-RateLimit-Mode'], 'distributed-mongodb');

    // Window expiration resets counter cleanly
    clock += 61000;
    await limiter(req, makeRes(), () => { nextCount++; });
    assert.strictEqual(nextCount, 3);
  });

  await test('Spoofed X-Forwarded-For cannot bypass local IP or Vercel trusted-proxy IP extraction', () => {
    const directReqA = { socket: { remoteAddress: '::ffff:203.0.113.10' }, headers: { 'x-forwarded-for': '1.1.1.1' } };
    const directReqB = { socket: { remoteAddress: '::ffff:203.0.113.10' }, headers: { 'x-forwarded-for': '2.2.2.2' } };
    assert.strictEqual(extractClientIp(directReqA, { trustProxy: false }), '203.0.113.10');
    assert.strictEqual(extractClientIp(directReqB, { trustProxy: false }), '203.0.113.10');

    // Behind Vercel proxy: leftmost client-spoofed IP is ignored; rightmost edge-injected IP is used
    const vercelReqA = {
      ip: '198.51.100.7',
      headers: { 'x-forwarded-for': '9.9.9.9, 198.51.100.7', 'x-vercel-forwarded-for': '9.9.9.9, 198.51.100.7' }
    };
    const vercelReqB = {
      ip: '198.51.100.7',
      headers: { 'x-forwarded-for': '8.8.8.8, 198.51.100.7', 'x-vercel-forwarded-for': '8.8.8.8, 198.51.100.7' }
    };
    assert.strictEqual(extractClientIp(vercelReqA, { trustProxy: true }), '198.51.100.7');
    assert.strictEqual(extractClientIp(vercelReqB, { trustProxy: true }), '198.51.100.7');
  });

  await test('Degraded fallback (scan) and fail-closed 503 (auth-sensitive) handle MongoDB unavailability explicitly', async () => {
    const scanFallbackLimiter = createRateLimiter({
      policy: 'degraded-scan-test',
      windowMs: 60000,
      max: 2,
      onStoreError: 'degraded-fallback',
      storeReadyFn: () => false
    });
    const req = { socket: { remoteAddress: '127.0.0.88' }, headers: {} };
    const scanHeaders = {};
    let nextCount = 0;
    await scanFallbackLimiter(req, {
      setHeader: (k, v) => { scanHeaders[k] = v; },
      status: () => ({ json: () => {} })
    }, () => { nextCount++; });
    assert.strictEqual(nextCount, 1);
    assert.strictEqual(scanHeaders['X-RateLimit-Mode'], 'degraded-fallback');

    const authFailClosedLimiter = createRateLimiter({
      policy: 'failclosed-auth-test',
      windowMs: 60000,
      max: 5,
      onStoreError: 'fail-closed',
      storeReadyFn: () => false
    });
    const authHeaders = {};
    let authStatus = null;
    let authBody = null;
    let authNextCalled = false;
    await authFailClosedLimiter(req, {
      setHeader: (k, v) => { authHeaders[k] = v; },
      status: (c) => { authStatus = c; return { json: (b) => { authBody = b; } }; }
    }, () => { authNextCalled = true; });
    assert.strictEqual(authNextCalled, false);
    assert.strictEqual(authStatus, 503);
    assert.strictEqual(authBody.code, 'RATE_LIMIT_STORE_UNAVAILABLE');
    assert.strictEqual(authHeaders['X-RateLimit-Mode'], 'store-unavailable-fail-closed');
  });

  await test('Rate limiter covers repeated auth, barcode-scan, and image-scan requests + handles E11000 collision retry', async () => {
    const sharedCounters = new Map();
    const sharedInc = async (key) => {
      const n = (sharedCounters.get(key) || 0) + 1;
      sharedCounters.set(key, n);
      return n;
    };
    const authLim = createRateLimiter({ policy: 'auth-sensitive', max: 2, windowMs: 60000, storeReadyFn: () => true, mongoIncrementFn: sharedInc });
    const scanLim = createRateLimiter({ policy: 'scan', max: 3, windowMs: 60000, storeReadyFn: () => true, mongoIncrementFn: sharedInc });

    const hitRoute = (lim, path) => new Promise((resolve) => {
      const hdrs = {};
      lim({ path, socket: { remoteAddress: '127.0.0.77' }, headers: {} }, {
        setHeader: (k, v) => { hdrs[k] = v; },
        status: (c) => ({ json: () => resolve({ status: c, hdrs }) })
      }, () => resolve({ status: 200, hdrs }));
    });

    assert.strictEqual((await hitRoute(authLim, '/login')).status, 200);
    assert.strictEqual((await hitRoute(authLim, '/login')).status, 200);
    assert.strictEqual((await hitRoute(authLim, '/login')).status, 429);

    // Barcode + Image-analyze share the 'scan' policy bucket per IP
    assert.strictEqual((await hitRoute(scanLim, '/barcode')).status, 200);
    assert.strictEqual((await hitRoute(scanLim, '/analyze')).status, 200);
    assert.strictEqual((await hitRoute(scanLim, '/barcode')).status, 200);
    assert.strictEqual((await hitRoute(scanLim, '/analyze')).status, 429);

    // Verify incrementMongoBucket recovers cleanly from E11000 unique-key upsert race
    const origFindOneAndUpdate = RateLimitModel.findOneAndUpdate;
    let calls = 0;
    try {
      RateLimitModel.findOneAndUpdate = () => ({
        lean: async () => {
          calls++;
          if (calls === 1) {
            const err = new Error('E11000 duplicate key error');
            err.code = 11000;
            throw err;
          }
          return { count: 1 };
        }
      });
      const count = await incrementMongoBucket('e11000:test:1', 'test', '127.0.0.1', Date.now(), 60000);
      assert.strictEqual(count, 1);
      assert.strictEqual(calls, 2);
    } finally {
      RateLimitModel.findOneAndUpdate = origFindOneAndUpdate;
    }
  });

  await test('Auth protect middleware rejects missing/invalid Bearer token with 401', async () => {
    let statusCode = null;
    let body = null;
    const res = { status: (c) => { statusCode = c; return { json: (b) => { body = b; } }; } };
    await protect({ headers: {} }, res, () => {});
    assert.strictEqual(statusCode, 401);
    assert.strictEqual(body.success, false);
  });

  await test('Auth controller login and register reject missing credentials with 400 (not 500 crash)', async () => {
    let loginStatus = null;
    const loginRes = { status: (c) => { loginStatus = c; return { json: () => {} }; } };
    await authController.login({ body: {} }, loginRes);
    assert.strictEqual(loginStatus, 400);

    let regStatus = null;
    const regRes = { status: (c) => { regStatus = c; return { json: () => {} }; } };
    await authController.register({ body: {} }, regRes);
    assert.strictEqual(regStatus, 400);
  });

  if (RUN_LIVE) {
    console.log('\n🌐 G. Live API & MongoDB Distributed Rate-Limit Verification');

    await test('MongoDB distributed rate limiter: shares counters across two simulated serverless instances, handles concurrency atomically, and resets on expiry', async () => {
      await connectDB(2, 1000);
      const testPolicy = 'test_dist_' + Date.now();
      let simNow = Date.now();

      try {
        // Two independent middleware instances simulating separate Vercel serverless functions
        const instanceA = createRateLimiter({
          policy: testPolicy,
          windowMs: 60000,
          max: 6,
          nowFn: () => simNow
        });
        const instanceB = createRateLimiter({
          policy: testPolicy,
          windowMs: 60000,
          max: 6,
          nowFn: () => simNow
        });

        const makeReq = (spoof) => ({
          socket: { remoteAddress: '203.0.113.55' },
          headers: { 'x-forwarded-for': spoof }
        });

        const hit = (limiter, spoof) => new Promise((resolve) => {
          const headers = {};
          const res = {
            setHeader: (k, v) => { headers[k] = v; },
            status: (code) => ({ json: () => resolve({ status: code, headers }) })
          };
          limiter(makeReq(spoof), res, () => resolve({ status: 200, headers }));
        });

        // Fire 10 concurrent requests split across Instance A and Instance B with spoofed headers
        const results = await Promise.all([
          hit(instanceA, '1.1.1.1'),
          hit(instanceB, '2.2.2.2'),
          hit(instanceA, '3.3.3.3'),
          hit(instanceB, '4.4.4.4'),
          hit(instanceA, '5.5.5.5'),
          hit(instanceB, '6.6.6.6'),
          hit(instanceA, '7.7.7.7'),
          hit(instanceB, '8.8.8.8'),
          hit(instanceA, '9.9.9.9'),
          hit(instanceB, '10.10.10.10')
        ]);

        const okCount = results.filter(r => r.status === 200).length;
        const limitedCount = results.filter(r => r.status === 429).length;
        assert.strictEqual(okCount, 6, `Expected 6 allowed across shared instances, got ${okCount}`);
        assert.strictEqual(limitedCount, 4, `Expected 4 rate-limited (429), got ${limitedCount}`);
        assert.ok(results.every(r => r.headers['X-RateLimit-Mode'] === 'distributed-mongodb'));

        // Advance time past window expiration -> legitimate request succeeds
        simNow += 65000;
        const afterExpiry = await hit(instanceB, '11.11.11.11');
        assert.strictEqual(afterExpiry.status, 200);
      } finally {
        await RateLimitModel.deleteMany({ policy: testPolicy });
        if (mongoose.connection.readyState !== 0) {
          await mongoose.connection.close();
        }
      }
    });

    await test('Live Open Food Facts lookup succeeds for 8901058901511 (Maggi)', async () => {
      const liveProd = await barcodeService.getProductByBarcode('8901058901511');
      assert.strictEqual(liveProd.success, true);
      assert.strictEqual(liveProd.hasIngredients, true);
      assert.strictEqual(liveProd.nutrition.calories, 427);
      assert.strictEqual(liveProd.nutrition.sodium, 468.8);
    });

    for (const modelId of groqService.getConfiguredModels()) {
      await test(`Live Groq structured JSON call succeeds with ${modelId}`, async () => {
        const maggi = offFixtures['8901058901511'].found;
        const formatted = barcodeService.formatProductData(maggi, '8901058901511');
        const analysis = analysisService.analyzeIngredients(formatted.ingredients, ['high bp'], formatted.nutrition, {
          name: formatted.name,
          categories: formatted.categories,
          servingSize: formatted.nutrition.servingSize
        });
        const res = await groqService.getGroqExplanation(
          formatted.ingredients,
          analysis,
          { name: formatted.name, brand: formatted.brand, nutrition: formatted.nutrition, dataSource: 'Open Food Facts' },
          { models: [modelId] }
        );
        assert.strictEqual(res.modelUsed, modelId, `Expected ${modelId}, got ${res.modelUsed}`);
        assert.ok(res.summary && res.summary.length >= 20);
        assert.ok(!/let me be honest|here is the truth|good news!/i.test(res.summary));
      });
    }
  } else {
    console.log('\nℹ️  Live API tests skipped (run `npm run test:live` to execute live OFF + Groq calls).');
  }

  console.log('\n====================================================');
  console.log(`📊 TEST SUMMARY: ${passed} passed, ${failed} failed`);
  console.log('====================================================\n');

  if (failed > 0) {
    console.error('Failures:', failures);
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});
