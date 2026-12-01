// backend/controllers/authController.js - WITH CONNECTION CHECK
const User = require('../models/User');
const { generateToken } = require('../middleware/auth');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { isConnected, connectDB } = require('../config/db');

// ============================================
// REGISTER - Sign Up
// ============================================
exports.register = async (req, res) => {
  try {
    // ✅ Check DB connection first
    if (!isConnected()) {
      console.log('⚠️ DB not connected, reconnecting...');
      await connectDB(3, 2000);
    }

    const { name, email, password } = req.body || {};

    if (typeof name !== 'string' || !name.trim() || typeof email !== 'string' || !email.trim() || typeof password !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'Please provide name, email, and password'
      });
    }

    const normalizedEmail = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return res.status(400).json({
        success: false,
        error: 'Please provide a valid email address'
      });
    }

    // Check if user already exists
    const userExists = await User.findOne({ email: normalizedEmail });
    if (userExists) {
      return res.status(400).json({
        success: false,
        error: 'Email already registered. Please login.'
      });
    }

    // Validate password length
    if (password.length < 6) {
      return res.status(400).json({
        success: false,
        error: 'Password must be at least 6 characters'
      });
    }

    // Create user
    const user = await User.create({
      name: name.trim(),
      email: normalizedEmail,
      password
    });

    // Generate JWT token
    const token = generateToken(user._id);

    res.status(201).json({
      success: true,
      message: 'Account created successfully!',
      token,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        healthConditions: user.healthConditions || [],
        createdAt: user.createdAt
      }
    });

  } catch (error) {
    console.error('Register Error:', error);
    // ✅ Better error response for DB issues
    if (error.name === 'MongoNetworkError' || error.name === 'MongooseError') {
      return res.status(503).json({
        success: false,
        error: 'Service temporarily unavailable. Please try again.'
      });
    }
    res.status(500).json({
      success: false,
      error: error.message || 'Registration failed'
    });
  }
};

// ============================================
// LOGIN
// ============================================
exports.login = async (req, res) => {
  try {
    // ✅ Check DB connection first
    if (!isConnected()) {
      console.log('⚠️ DB not connected, reconnecting...');
      await connectDB(3, 2000);
    }

    const { email, password } = req.body || {};

    if (typeof email !== 'string' || !email.trim() || typeof password !== 'string' || !password) {
      return res.status(400).json({
        success: false,
        error: 'Please provide email and password'
      });
    }

    // Find user with password
    const user = await User.findOne({ email: email.trim().toLowerCase() }).select('+password');
    
    if (!user) {
      return res.status(401).json({
        success: false,
        error: 'Invalid email or password'
      });
    }

    // Check password
    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      return res.status(401).json({
        success: false,
        error: 'Invalid email or password'
      });
    }

    // Update last login
    user.lastLogin = new Date();
    await user.save();

    // Generate token
    const token = generateToken(user._id);

    res.json({
      success: true,
      message: 'Login successful!',
      token,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        healthConditions: user.healthConditions || [],
        customConditions: user.customConditions || []
      }
    });

  } catch (error) {
    console.error('Login Error:', error);
    if (error.name === 'MongoNetworkError' || error.name === 'MongooseError') {
      return res.status(503).json({
        success: false,
        error: 'Service temporarily unavailable. Please try again.'
      });
    }
    res.status(500).json({
      success: false,
      error: error.message || 'Login failed'
    });
  }
};

// ============================================
// GET CURRENT USER
// ============================================
exports.getMe = async (req, res) => {
  try {
    // ✅ Check DB connection first
    if (!isConnected()) {
      console.log('⚠️ DB not connected, reconnecting...');
      await connectDB(3, 2000);
    }

    const user = await User.findById(req.user.id);
    
    res.json({
      success: true,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        healthConditions: user.healthConditions || [],
        customConditions: user.customConditions || [],
        createdAt: user.createdAt
      }
    });
  } catch (error) {
    console.error('GetMe Error:', error);
    if (error.name === 'MongoNetworkError' || error.name === 'MongooseError') {
      return res.status(503).json({
        success: false,
        error: 'Service temporarily unavailable. Please try again.'
      });
    }
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// ============================================
// FORGOT PASSWORD - REAL EMAIL VERSION
// ============================================
exports.forgotPassword = async (req, res) => {
  try {
    // ✅ Check DB connection first
    if (!isConnected()) {
      console.log('⚠️ DB not connected, reconnecting...');
      await connectDB(3, 2000);
    }

    const { email } = req.body || {};

    if (typeof email !== 'string' || !email.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Please provide your email address'
      });
    }

    const user = await User.findOne({ email: email.trim().toLowerCase() });
    if (!user) {
      return res.status(404).json({
        success: false,
        error: 'No account found with this email'
      });
    }

    // Generate reset token
    const resetToken = crypto.randomBytes(20).toString('hex');
    user.resetPasswordToken = resetToken;
    user.resetPasswordExpires = Date.now() + 3600000; // 1 hour
    await user.save();

    // Send real email
    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
      }
    });

    const resetUrl = `${process.env.FRONTEND_URL || 'http://localhost:5000'}/reset-password/${resetToken}`;

    await transporter.sendMail({
      from: process.env.EMAIL_USER,
      to: user.email,
      subject: '🔐 NutriScan AI - Password Reset',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; padding: 20px; background: #f5f5f5; border-radius: 12px;">
          <div style="text-align: center; margin-bottom: 20px;">
            <h1 style="color: #2E7D32;">🍎 NutriScan AI</h1>
            <p style="color: #666;">Password Reset Request</p>
          </div>
          <div style="background: white; padding: 24px; border-radius: 8px; box-shadow: 0 2px 10px rgba(0,0,0,0.1);">
            <p style="color: #333;">Hello <strong>${user.name}</strong>,</p>
            <p style="color: #555;">Click the button below to reset your password:</p>
            <div style="text-align: center; margin: 24px 0;">
              <a href="${resetUrl}" style="background: #2E7D32; color: white; padding: 12px 30px; border-radius: 8px; text-decoration: none; font-weight: bold; display: inline-block;">
                🔐 Reset Password
              </a>
            </div>
            <p style="color: #888; font-size: 13px;">This link expires in 1 hour.</p>
            <p style="color: #888; font-size: 13px;">If you didn't request this, please ignore this email.</p>
          </div>
          <p style="text-align: center; color: #888; font-size: 12px; margin-top: 20px;">
            NutriScan AI - Scan Smart. Eat Better.
          </p>
        </div>
      `
    });

    console.log(`📧 Reset email sent to: ${user.email}`);

    res.json({
      success: true,
      message: '✅ Password reset link sent to your email!'
    });

  } catch (error) {
    console.error('Forgot Password Error:', error);
    if (error.name === 'MongoNetworkError' || error.name === 'MongooseError') {
      return res.status(503).json({
        success: false,
        error: 'Service temporarily unavailable. Please try again.'
      });
    }
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to send reset email'
    });
  }
};

// ============================================
// RESET PASSWORD
// ============================================
exports.resetPassword = async (req, res) => {
  try {
    // ✅ Check DB connection first
    if (!isConnected()) {
      console.log('⚠️ DB not connected, reconnecting...');
      await connectDB(3, 2000);
    }

    const { token } = req.params;
    const { password } = req.body;

    if (!password || password.length < 6) {
      return res.status(400).json({
        success: false,
        error: 'Password must be at least 6 characters'
      });
    }

    // Find user with valid token
    const user = await User.findOne({
      resetPasswordToken: token,
      resetPasswordExpires: { $gt: Date.now() }
    });

    if (!user) {
      return res.status(400).json({
        success: false,
        error: 'Invalid or expired reset token'
      });
    }

    // Update password
    user.password = password;
    user.resetPasswordToken = undefined;
    user.resetPasswordExpires = undefined;
    await user.save();

    // Generate new token for auto-login
    const newToken = generateToken(user._id);

    res.json({
      success: true,
      message: 'Password reset successful!',
      token: newToken,
      user: {
        id: user._id,
        name: user.name,
        email: user.email
      }
    });

  } catch (error) {
    console.error('Reset Password Error:', error);
    if (error.name === 'MongoNetworkError' || error.name === 'MongooseError') {
      return res.status(503).json({
        success: false,
        error: 'Service temporarily unavailable. Please try again.'
      });
    }
    res.status(500).json({
      success: false,
      error: error.message || 'Password reset failed'
    });
  }
};

// ============================================
// UPDATE PROFILE
// ============================================
exports.updateProfile = async (req, res) => {
  try {
    // ✅ Check DB connection first
    if (!isConnected()) {
      console.log('⚠️ DB not connected, reconnecting...');
      await connectDB(3, 2000);
    }

    const { name, healthConditions, customConditions } = req.body || {};
    
    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({
        success: false,
        error: 'User not found'
      });
    }
    
    if (typeof name === 'string' && name.trim()) {
      user.name = name.trim().slice(0, 80);
    }
    if (Array.isArray(healthConditions)) {
      user.healthConditions = healthConditions
        .filter(c => typeof c === 'string')
        .map(c => c.trim().slice(0, 60))
        .filter(Boolean)
        .slice(0, 30);
    }
    if (Array.isArray(customConditions)) {
      user.customConditions = customConditions
        .filter(c => typeof c === 'string')
        .map(c => c.trim().slice(0, 60))
        .filter(Boolean)
        .slice(0, 20);
    }
    
    await user.save();

    res.json({
      success: true,
      message: 'Profile updated successfully',
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        healthConditions: user.healthConditions || [],
        customConditions: user.customConditions || []
      }
    });

  } catch (error) {
    console.error('Update Profile Error:', error);
    if (error.name === 'MongoNetworkError' || error.name === 'MongooseError') {
      return res.status(503).json({
        success: false,
        error: 'Service temporarily unavailable. Please try again.'
      });
    }
    res.status(500).json({
      success: false,
      error: error.message || 'Profile update failed'
    });
  }
};

// ============================================
// CHANGE PASSWORD
// ============================================
exports.changePassword = async (req, res) => {
  try {
    // ✅ Check DB connection first
    if (!isConnected()) {
      console.log('⚠️ DB not connected, reconnecting...');
      await connectDB(3, 2000);
    }

    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        error: 'Please provide current and new password'
      });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({
        success: false,
        error: 'New password must be at least 6 characters'
      });
    }

    const user = await User.findById(req.user.id).select('+password');
    
    const isMatch = await user.comparePassword(currentPassword);
    if (!isMatch) {
      return res.status(401).json({
        success: false,
        error: 'Current password is incorrect'
      });
    }

    user.password = newPassword;
    await user.save();

    res.json({
      success: true,
      message: 'Password changed successfully'
    });

  } catch (error) {
    console.error('Change Password Error:', error);
    if (error.name === 'MongoNetworkError' || error.name === 'MongooseError') {
      return res.status(503).json({
        success: false,
        error: 'Service temporarily unavailable. Please try again.'
      });
    }
    res.status(500).json({
      success: false,
      error: error.message || 'Password change failed'
    });
  }
};