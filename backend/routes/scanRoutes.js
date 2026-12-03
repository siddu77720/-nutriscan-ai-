// backend/routes/scanRoutes.js - UPDATED WITH INGREDIENTS CHECK

const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const ocrService = require('../services/ocrService');
const analysisService = require('../services/analysisService');
const { getGroqExplanation } = require('../services/groqService');
const barcodeService = require('../services/barcodeService');

const storage = multer.memoryStorage();
const upload = multer({ 
  storage: storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowedTypes = /jpeg|jpg|png|gif|webp/i;
    if (allowedTypes.test(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only images allowed'));
    }
  }
});

// ============================================
// EXISTING ENDPOINT - Image OCR Analysis
// ============================================
const handleUpload = (req, res, next) => {
  upload.single('image')(req, res, (err) => {
    if (err) {
      return res.status(400).json({
        success: false,
        error: err.code === 'LIMIT_FILE_SIZE'
          ? 'Image size must be 10MB or less'
          : (err.message || 'Invalid image upload')
      });
    }
    next();
  });
};

router.post('/analyze', handleUpload, async (req, res) => {
  try {
    console.log('\n=========================================');
    console.log('🟢 NEW SCAN REQUEST RECEIVED');
    console.log('=========================================');
    
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No image uploaded' });
    }
    
    let healthConditions = [];
    if (req.body.healthConditions) {
      try {
        const parsed = JSON.parse(req.body.healthConditions);
        if (Array.isArray(parsed)) {
          healthConditions = parsed.filter(c => typeof c === 'string');
        }
        console.log('Health conditions:', healthConditions);
      } catch (e) {}
    }
    
    console.log('Running OCR on image...');
    const ocrResult = await ocrService.extractIngredientsFromImage(req.file.buffer, req.file.mimetype);
    
    if (!ocrResult.success) {
      console.log('OCR Failed:', ocrResult.error);
      return res.status(400).json({ success: false, error: ocrResult.error });
    }
    
    console.log('OCR Success. Text length:', ocrResult.extractedText.length);
    
    console.log('Analyzing ingredients...');
    const ingredientsForAnalysis = ocrResult.ingredientsFound ? ocrResult.ingredientsText : '';
    const analysis = analysisService.analyzeIngredients(
      ingredientsForAnalysis,
      healthConditions,
      ocrResult.extractedNutrition
    );
    
    if (!analysis.success) {
      console.log('Analysis Failed:', analysis.error);
      return res.status(400).json({ success: false, error: analysis.error });
    }
    
    console.log('⭐ Score:', analysis.score, '/10');
    console.log('📊 Rating:', analysis.rating);
    
    console.log('Getting AI explanation...');
    const explanation = await getGroqExplanation(
      ingredientsForAnalysis,
      analysis,
      {
        nutrition: ocrResult.extractedNutrition,
        dataSource: 'ocr.space',
        ocrMeta: {
          ingredientsFound: ocrResult.ingredientsFound,
          ingredientsUncertain: ocrResult.ingredientsUncertain,
          ingredientExtractionMethod: ocrResult.ingredientExtractionMethod,
          basisUncertain: Boolean(ocrResult.extractedNutrition?.basisUncertain),
          ambiguousFields: ocrResult.extractedNutrition?.ambiguousFields || []
        }
      }
    );
    
    console.log('✅ Sending response to client');
    
    res.json({
      success: true,
      analysis: {
        score: analysis.score,
        rating: analysis.rating,
        ratingColor: analysis.ratingColor,
        harmfulIngredients: analysis.harmfulIngredients,
        goodIngredients: analysis.goodIngredients,
        warnings: analysis.warnings,
        scoreBreakdown: analysis.scoreBreakdown,
        extractedText: ocrResult.extractedText,
        rawText: ocrResult.rawText,
        ingredientsText: ocrResult.ingredientsText,
        ingredientsFound: ocrResult.ingredientsFound,
        ingredientsUncertain: ocrResult.ingredientsUncertain,
        extractedNutrition: ocrResult.extractedNutrition,
        missingFields: ocrResult.missingFields || [],
        ocrConfidence: ocrResult.confidence,
        confidenceSource: ocrResult.confidenceSource,
        dataSource: ocrResult.source
      },
      explanation: explanation
    });
    
  } catch (error) {
    console.error('❌ Server Error:', error);
    res.status(500).json({ success: false, error: 'Server error: ' + error.message });
  }
});

// ============================================
// EXISTING ENDPOINT - Text Analysis
// ============================================
router.post('/analyze-text', async (req, res) => {
  try {
    const { ingredientsText, healthConditions } = req.body || {};
    
    if (typeof ingredientsText !== 'string' || ingredientsText.trim().length < 10) {
      return res.status(400).json({ success: false, error: 'Enter valid ingredients (min 10 characters)' });
    }

    const safeConditions = Array.isArray(healthConditions)
      ? healthConditions.filter(c => typeof c === 'string')
      : [];
    
    const analysis = analysisService.analyzeIngredients(ingredientsText, safeConditions);
    
    if (!analysis.success) {
      return res.status(400).json({ success: false, error: analysis.error });
    }
    
    const explanation = await getGroqExplanation(ingredientsText, analysis, { dataSource: 'manual_text' });
    
    res.json({
      success: true,
      analysis: {
        score: analysis.score,
        rating: analysis.rating,
        ratingColor: analysis.ratingColor,
        harmfulIngredients: analysis.harmfulIngredients,
        goodIngredients: analysis.goodIngredients,
        warnings: analysis.warnings,
        scoreBreakdown: analysis.scoreBreakdown
      },
      explanation: explanation
    });
  } catch (error) {
    console.error('Error:', error);
    res.status(500).json({ success: false, error: 'Server error' });
  }
});

// ============================================
// NEW ENDPOINT - Barcode Scanner
// UPDATED: Check for ingredients_missing error
// ============================================
router.post('/barcode', async (req, res) => {
  try {
    console.log('\n=========================================');
    console.log('📦 NEW BARCODE REQUEST RECEIVED');
    console.log('=========================================');
    
    const { barcode, healthConditions } = req.body;
    
    if (!barcode) {
      return res.status(400).json({ 
        success: false, 
        error: 'Barcode is required' 
      });
    }
    
    console.log(`📷 Scanning barcode: ${barcode}`);
    
    // Fetch product from barcode service
    const product = await barcodeService.getProductByBarcode(barcode);
    
    if (!product.success) {
      console.log('❌ Product not found:', product.error);
      return res.status(404).json({
        success: false,
        error: product.error || 'Product not found. Try manual entry.'
      });
    }

    // NEW: Check if ingredients are missing (still return available valid nutrition & dataQuality)
    if (product.hasIngredients === false) {
      console.log('⚠️ Ingredients missing for product:', product.name);
      
      return res.json({
        success: false,
        error: 'ingredients_missing',
        message: '⚠️ No ingredients found for this product in our database.',
        suggestion: '💡 Please use "Upload Image" mode to scan the ingredients label from the product packaging for accurate analysis.',
        product: {
          name: product.name,
          brand: product.brand,
          barcode: product.barcode,
          image: product.image,
          ingredients: '',
          nutrition: product.nutrition || {},
          dataQuality: product.dataQuality || null,
          source: product.source || 'Open Food Facts'
        }
      });
    }
    
    console.log('✅ Product found:', product.name);
    console.log('🏷️ Brand:', product.brand);
    console.log('📊 Ingredients length:', product.ingredients?.length || 0);
    
    const safeConditions = Array.isArray(healthConditions)
      ? healthConditions.filter(c => typeof c === 'string')
      : [];

    // Analyze ingredients + normalized nutrition using existing analysis service
    const analysis = analysisService.analyzeIngredients(
      product.ingredients || '',
      safeConditions,
      product.nutrition,
      {
        name: product.name,
        categories: product.categories,
        servingSize: product.nutrition?.servingSize
      }
    );
    
    const productInfo = {
      name: product.name,
      brand: product.brand,
      categories: product.categories,
      nutrition: product.nutrition,
      dataSource: product.source || 'Open Food Facts'
    };

    if (!analysis.success) {
      console.log('⚠️ Analysis fallback: Using default analysis');
      // If analysis fails, create a basic analysis
      const fallbackAnalysis = {
        success: true,
        score: 5,
        rating: 'Moderate',
        ratingColor: 'orange',
        harmfulIngredients: [],
        goodIngredients: [],
        warnings: [],
        ingredientsList: product.ingredients ? product.ingredients.split(',').slice(0, 10) : [],
        rawText: product.ingredients || ''
      };
      
      // Get AI explanation with fallback
      const explanation = await getGroqExplanation(
        product.ingredients || product.name,
        fallbackAnalysis,
        productInfo
      );
      
      return res.json({
        success: true,
        product: {
          name: product.name,
          brand: product.brand,
          barcode: product.barcode,
          image: product.image,
          ingredients: product.ingredients,
          nutrition: product.nutrition
        },
        analysis: {
          score: fallbackAnalysis.score,
          rating: fallbackAnalysis.rating,
          ratingColor: fallbackAnalysis.ratingColor,
          harmfulIngredients: fallbackAnalysis.harmfulIngredients,
          goodIngredients: fallbackAnalysis.goodIngredients,
          warnings: fallbackAnalysis.warnings
        },
        explanation: explanation
      });
    }
    
    console.log('⭐ Score:', analysis.score, '/10');
    console.log('📊 Rating:', analysis.rating);
    
    // Get AI explanation
    console.log('Getting AI explanation...');
    const explanation = await getGroqExplanation(
      product.ingredients || product.name,
      analysis,
      productInfo
    );
    
    console.log('✅ Sending barcode response to client');
    
    res.json({
      success: true,
      product: {
        name: product.name,
        brand: product.brand,
        barcode: product.barcode,
        image: product.image,
        ingredients: product.ingredients,
        nutrition: product.nutrition,
        dataQuality: product.dataQuality || null,
        summary: product.summary,
        source: product.source || 'Open Food Facts'
      },
      analysis: {
        score: analysis.score,
        rating: analysis.rating,
        ratingColor: analysis.ratingColor,
        harmfulIngredients: analysis.harmfulIngredients,
        goodIngredients: analysis.goodIngredients,
        warnings: analysis.warnings,
        scoreBreakdown: analysis.scoreBreakdown
      },
      explanation: explanation
    });
    
  } catch (error) {
    console.error('❌ Barcode Server Error:', error);
    res.status(500).json({ 
      success: false, 
      error: 'Server error: ' + error.message 
    });
  }
});

// ============================================
// NEW ENDPOINT - Search Product by Name
// ============================================
router.post('/barcode/search', async (req, res) => {
  try {
    const { query } = req.body;
    
    if (!query || query.length < 2) {
      return res.status(400).json({
        success: false,
        error: 'Search query is required (min 2 characters)'
      });
    }
    
    console.log(`🔍 Searching products for: ${query}`);
    
    const results = await barcodeService.searchProductByName(query);
    
    res.json({
      success: true,
      results: results
    });
    
  } catch (error) {
    console.error('Search error:', error);
    res.status(500).json({
      success: false,
      error: 'Search failed: ' + error.message
    });
  }
});

module.exports = router;