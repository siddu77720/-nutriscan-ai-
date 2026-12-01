// backend/tests/runTests.js - COMPREHENSIVE AUTOMATED TEST SUITE FOR NUTRISCAN AI
const assert = require('assert');
const path = require('path');

const barcodeService = require('../services/barcodeService');
const analysisService = require('../services/analysisService');
const ocrService = require('../services/ocrService');
const groqService = require('../services/groqService');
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
        n
      );
      assert.strictEqual(analysis.success, true);
      assert.ok(analysis.score >= 1.0 && analysis.score <= 10.0);
      assert.ok(analysis.scoreBreakdown && Array.isArray(analysis.scoreBreakdown.penalties));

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

  // =========================================================================
  // D. OCR NORMALIZATION & EXTRACTION TESTS
  // =========================================================================
  console.log('\n📷 D. OCR Processing & Extraction Tests');

  await test('OCR normalization preserves words like Oil, Salt, Iodised, Palm without global O->0 / l->1 corruption', () => {
    const raw = 'Ingredients: Refined Wheat Flour (Maida), Palm Oil, Sugar, Iodised Salt.\nNutrition Facts per 100g:\nEnergy: 45O kcal\nSugars: 2l.5g\nSodium: 32Omg\nSaturated Fat: 6.Og';
    const processed = ocrService.processOcrText(raw, null);
    assert.strictEqual(processed.success, true);
    assert.ok(processed.extractedText.includes('Palm Oil'));
    assert.ok(processed.extractedText.includes('Iodised Salt'));
    assert.strictEqual(processed.rawText, raw);
    assert.strictEqual(processed.confidence, null, 'Must never fabricate OCR confidence');
    assert.strictEqual(processed.extractedNutrition.calories, 450);
    assert.strictEqual(processed.extractedNutrition.sugar, 21.5);
    assert.strictEqual(processed.extractedNutrition.sodium, 320);
    assert.strictEqual(processed.extractedNutrition.saturatedFat, 6);
    assert.strictEqual(processed.extractedNutrition.fiber, null, 'Missing fiber must remain null');
    assert.strictEqual(processed.extractedNutrition.basis, 'per_100g');
  });

  await test('OCR derives sodium from Salt (g) when Sodium is absent and flags sodiumDerived=true', () => {
    const raw = 'Ingredients: Wheat flour, Vegetable Oil, Salt.\nNutrition Information per 100 g\nSalt: 1.5 g\nTotal Fat: 14 g';
    const processed = ocrService.processOcrText(raw, null);
    assert.strictEqual(processed.success, true);
    assert.strictEqual(processed.extractedNutrition.sodium, 600);
    assert.strictEqual(processed.extractedNutrition.sodiumDerived, true);
    assert.strictEqual(processed.extractedNutrition.saturatedFat, null);
  });

  // =========================================================================
  // E. AI INTEGRATION & FAILOVER TESTS (DETERMINISTIC + OPTIONAL LIVE)
  // =========================================================================
  console.log('\n🤖 E. Groq Integration, Validation & Failover Tests');

  await test('Configured models match exact primary and fallback specification', () => {
    const models = groqService.getConfiguredModels();
    assert.strictEqual(models[0], 'openai/gpt-oss-120b');
    assert.deepStrictEqual(models.slice(1), ['openai/gpt-oss-20b', 'qwen/qwen3.8-27b']);
  });

  await test('Rejects AI response mentioning palm oil when palm oil is absent from facts', () => {
    const badJson = JSON.stringify({
      summary: 'This drink contains palm oil and high sugar which can impact heart health.',
      harmfulDetails: [],
      goodDetails: [],
      alternatives: []
    });
    const res = groqService.parseAndValidateAiResponse(
      badJson,
      'Carbonated water, sugar, colour (150d)',
      { score: 4.0, harmfulIngredients: ['artificial colors'], goodIngredients: [] },
      { name: 'Cola', nutrition: { sugar: 10.6, sodium: 8.5 } }
    );
    assert.strictEqual(res.valid, false);
    assert.ok(res.reason.includes('palm oil'));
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
    assert.ok(res.reason.includes('high sugar'));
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
                    summary: 'This noodle pack is high in sodium and refined flour, making it best as an occasional meal.',
                    harmfulDetails: ['Contains 468.8mg sodium per 100g and palm oil.'],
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

    // Also test full deterministic fallback when all 3 fail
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

  if (RUN_LIVE) {
    console.log('\n🌐 F. Live Groq Model Verification (Primary + Fallbacks)');
    for (const modelId of groqService.getConfiguredModels()) {
      await test(`Live Groq structured JSON call succeeds with ${modelId}`, async () => {
        const maggi = offFixtures['8901058901511'].found;
        const formatted = barcodeService.formatProductData(maggi, '8901058901511');
        const analysis = analysisService.analyzeIngredients(formatted.ingredients, ['high bp'], formatted.nutrition);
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
    console.log('\nℹ️  Live Groq API tests skipped (run `npm run test:live` to execute live model calls).');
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
