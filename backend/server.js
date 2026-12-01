// backend/server.js - FIXED
const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const path = require('path');
const { connectDB, isConnected } = require('./config/db');
const { createRateLimiter } = require('./middleware/rateLimit');

dotenv.config({ path: path.join(__dirname, '.env') });

const app = express();
if (process.env.VERCEL === '1' || process.env.TRUST_PROXY === 'true') {
    app.set('trust proxy', 1);
}

// Basic HTTP security headers
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
});

// ============================================
// ✅ CONNECT TO MONGODB ON STARTUP (WITH RETRY)
// ============================================
// connectDB() already has retry logic, just call it
connectDB().catch(err => {
    console.error('❌ Startup MongoDB Error:', err.message);
});

// ============================================
// ✅ MIDDLEWARE: Check DB connection before each request
// ============================================
const ensureDbConnection = async (req, res, next) => {
    try {
        if (!isConnected()) {
            console.log('⚠️ DB disconnected, reconnecting...');
            await connectDB(3, 2000);
        }
        next();
    } catch (error) {
        console.error('❌ DB connection failed:', error.message);
        res.status(503).json({
            success: false,
            error: 'Service temporarily unavailable. Please try again.'
        });
    }
};

// Apply to all API routes
app.use('/api', ensureDbConnection);

// ============================================
// MIDDLEWARE
// ============================================
const allowedOrigins = new Set([
    'http://localhost:5000',
    'http://127.0.0.1:5000',
    'http://localhost:3000',
    'http://127.0.0.1:3000'
]);
if (process.env.FRONTEND_URL) {
    allowedOrigins.add(process.env.FRONTEND_URL.replace(/\/$/, ''));
}

app.use(cors({
    origin: (origin, callback) => {
        if (!origin) return callback(null, true); // same-origin / server-to-server / mobile
        const cleanOrigin = origin.replace(/\/$/, '');
        if (allowedOrigins.has(cleanOrigin) || /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(cleanOrigin)) {
            return callback(null, true);
        }
        return callback(null, false);
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Static files
app.use(express.static(path.join(__dirname, '../frontend')));

// ============================================
// ROUTES
// ============================================
const authRoutes = require('./routes/authRoutes');
const scanRoutes = require('./routes/scanRoutes');
const userRoutes = require('./routes/userRoutes');
const historyRoutes = require('./routes/historyRoutes');

const authSensitiveLimiter = createRateLimiter({
    policy: 'auth-sensitive',
    windowMs: 15 * 60 * 1000,
    max: 40,
    onStoreError: 'fail-closed',
    message: 'Too many authentication attempts. Please wait a few minutes.',
    unavailableMessage: 'Authentication security service is temporarily unavailable. Please try again shortly.'
});
const authSessionLimiter = createRateLimiter({
    policy: 'auth-session',
    windowMs: 15 * 60 * 1000,
    max: 120,
    onStoreError: 'degraded-fallback',
    message: 'Too many account requests. Please wait a few minutes.'
});
const scanLimiter = createRateLimiter({
    policy: 'scan',
    windowMs: 15 * 60 * 1000,
    max: 60,
    onStoreError: 'degraded-fallback',
    message: 'Too many scan requests. Please wait a few minutes.'
});

const authRouterLimiter = (req, res, next) => {
    const cleanPath = (req.path || '/').replace(/\/+$/, '') || '/';
    if (
        cleanPath === '/login' ||
        cleanPath === '/register' ||
        cleanPath === '/forgot-password' ||
        cleanPath.startsWith('/reset-password')
    ) {
        return authSensitiveLimiter(req, res, next);
    }
    return authSessionLimiter(req, res, next);
};

app.use('/api/auth', authRouterLimiter, authRoutes);
app.use('/api/scan', scanLimiter, scanRoutes);
app.use('/api/user', userRoutes);
app.use('/api/history', historyRoutes);

// ============================================
// FRONTEND ROUTES
// ============================================
app.get('/reset-password', (req, res) => {
    res.sendFile(path.join(__dirname, '../frontend/index.html'));
});

app.get('/reset-password/:token', (req, res) => {
    res.sendFile(path.join(__dirname, '../frontend/index.html'));
});

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, '../frontend/index.html'));
});

// 404 handler
app.use((req, res) => {
    res.sendFile(path.join(__dirname, '../frontend/index.html'));
});

// ============================================
// ERROR HANDLER
// ============================================
app.use((err, req, res, next) => {
    console.error('❌ Error:', err.message);
    res.status(err.status || 500).json({
        success: false,
        error: err.message || 'Internal server error'
    });
});

if (require.main === module) {
    const PORT = process.env.PORT || 5000;
    app.listen(PORT, () => {
        console.log(`🚀 Server running locally at http://localhost:${PORT}`);
    });
}

module.exports = app;