const jwt = require('jsonwebtoken');
require('dotenv').config();
const { supabase } = require('../config/database');

const JWT_SECRET = process.env.JWT_SECRET || 'default-secret-key';

// Lightweight 60s user lookup cache so stale JWT IDs from earlier sessions heal transparently
const userResolveCache = new Map();

async function resolveCanonicalUser(decoded) {
  const cacheKey = `${decoded.id}:${decoded.email || decoded.employee_id || ''}`;
  const cached = userResolveCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }

  let { data: user } = await supabase
    .from('users')
    .select('id, employee_id, name, email, role, is_active')
    .eq('id', decoded.id)
    .maybeSingle();

  // If DB ID changed (e.g. from earlier SQLite migration), resolve cleanly by email or employee_id
  if (!user && (decoded.email || decoded.employee_id)) {
    if (decoded.email) {
      const res = await supabase
        .from('users')
        .select('id, employee_id, name, email, role, is_active')
        .eq('email', decoded.email)
        .maybeSingle();
      user = res.data;
    }
    if (!user && decoded.employee_id) {
      const res = await supabase
        .from('users')
        .select('id, employee_id, name, email, role, is_active')
        .eq('employee_id', decoded.employee_id)
        .maybeSingle();
      user = res.data;
    }
  }

  if (user) {
    userResolveCache.set(cacheKey, { user, expiresAt: Date.now() + 60000 });
  }
  return user || null;
}

// Verify JWT token
async function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN

  if (!token) {
    return res.status(401).json({ error: 'Token tidak ditemukan. Silakan login terlebih dahulu.' });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const canonical = await resolveCanonicalUser(decoded);
    if (!canonical || canonical.is_active !== 1) {
      return res.status(401).json({ error: 'Sesi tidak valid atau akun dinonaktifkan. Silakan login ulang.' });
    }
    req.user = {
      id: canonical.id,
      employee_id: canonical.employee_id,
      name: canonical.name,
      email: canonical.email,
      role: canonical.role,
    };
    next();
  } catch (err) {
    return res.status(403).json({ error: 'Token tidak valid atau sudah expired.' });
  }
}

// Check if user is admin
function requireAdmin(req, res, next) {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Akses ditolak. Hanya admin yang bisa mengakses.' });
  }
  next();
}

// Generate JWT token
function generateToken(user) {
  return jwt.sign(
    {
      id: user.id,
      employee_id: user.employee_id,
      name: user.name,
      email: user.email,
      role: user.role,
    },
    JWT_SECRET,
    { expiresIn: '24h' }
  );
}

module.exports = { authenticateToken, requireAdmin, generateToken };
