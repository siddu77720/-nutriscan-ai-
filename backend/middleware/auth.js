// backend/middleware/auth.js
const jwt = require('jsonwebtoken');
const User = require('../models/User');

const protect = async (req, res, next) => {
  let token;

  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
    try {
      token = req.headers.authorization.split(' ')[1];
      if (!token || token === 'null' || token === 'undefined') {
        return res.status(401).json({
          success: false,
          error: 'Not authorized, no token'
        });
      }
      if (!process.env.JWT_SECRET) {
        console.error('❌ JWT_SECRET environment variable is not set');
        return res.status(500).json({
          success: false,
          error: 'Server configuration error: JWT_SECRET missing'
        });
      }
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      req.user = await User.findById(decoded.id).select('-password');
      
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: 'User not found'
        });
      }
      
      next();
    } catch (error) {
      const errorMessage = error.name === 'TokenExpiredError'
        ? 'Session expired. Please login again.'
        : 'Not authorized, token failed';
      return res.status(401).json({
        success: false,
        error: errorMessage
      });
    }
  }

  if (!token) {
    return res.status(401).json({
      success: false,
      error: 'Not authorized, no token'
    });
  }
};

const generateToken = (id) => {
  return jwt.sign({ id }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRE || '7d'
  });
};

module.exports = { protect, generateToken };