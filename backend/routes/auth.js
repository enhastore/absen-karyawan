const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const { supabase } = require('../config/database');
const { authenticateToken, generateToken } = require('../middleware/auth');

// POST /api/auth/login
router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email / Nama Pengguna dan kata sandi harus diisi.' });
    }

    const inputVal = email.trim();
    const { data: users, error } = await supabase
      .from('users')
      .select('*, departments(name)')
      .eq('is_active', 1);

    if (error) throw error;

    const lowerInput = inputVal.toLowerCase();
    const user = (users || []).find(u =>
      u.email.toLowerCase() === lowerInput ||
      u.employee_id.toLowerCase() === lowerInput ||
      u.name.toLowerCase() === lowerInput ||
      u.email.toLowerCase().startsWith(`${lowerInput}@`)
    );

    if (!user) {
      return res.status(401).json({ error: 'Email/Username atau kata sandi salah.' });
    }

    const isValid = bcrypt.compareSync(password, user.password_hash);
    if (!isValid) {
      return res.status(401).json({ error: 'Email/Username atau kata sandi salah.' });
    }

    const token = generateToken(user);
    const deptName = user.departments ? user.departments.name : null;

    res.json({
      message: 'Login berhasil!',
      token,
      user: {
        id: user.id,
        employee_id: user.employee_id,
        name: user.name,
        email: user.email,
        role: user.role,
        department: deptName,
        position: user.position,
        avatar: user.avatar,
      },
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// GET /api/auth/me
router.get('/me', authenticateToken, async (req, res) => {
  try {
    const { data: user, error } = await supabase
      .from('users')
      .select('*, departments(name)')
      .eq('id', req.user.id)
      .maybeSingle();

    if (error) throw error;
    if (!user) return res.status(404).json({ error: 'User tidak ditemukan.' });

    const formatted = {
      ...user,
      department_name: user.departments ? user.departments.name : null,
    };
    delete formatted.password_hash;
    delete formatted.departments;
    res.json({ user: formatted });
  } catch (err) {
    console.error('Get /me error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// PUT /api/auth/change-password
router.put('/change-password', authenticateToken, async (req, res) => {
  try {
    const { current_password, new_password } = req.body;
    const { data: user, error } = await supabase
      .from('users')
      .select('id, password_hash')
      .eq('id', req.user.id)
      .maybeSingle();

    if (error) throw error;
    if (!user) return res.status(404).json({ error: 'User tidak ditemukan.' });
    if (!bcrypt.compareSync(current_password, user.password_hash)) {
      return res.status(400).json({ error: 'Password lama salah.' });
    }

    const hash = bcrypt.hashSync(new_password, 10);
    const { error: updErr } = await supabase
      .from('users')
      .update({ password_hash: hash, updated_at: new Date().toISOString() })
      .eq('id', req.user.id);

    if (updErr) throw updErr;
    res.json({ message: 'Password berhasil diubah.' });
  } catch (err) {
    console.error('Change password error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// PUT /api/auth/profile
router.put('/profile', authenticateToken, async (req, res) => {
  try {
    const { name, phone } = req.body;
    const { data: user, error } = await supabase
      .from('users')
      .select('*')
      .eq('id', req.user.id)
      .maybeSingle();

    if (error) throw error;
    if (!user) return res.status(404).json({ error: 'User tidak ditemukan.' });

    const newName = name && name.trim() ? name.trim() : user.name;
    const newPhone = phone !== undefined ? phone.trim() : user.phone;

    const { error: updErr } = await supabase
      .from('users')
      .update({ name: newName, phone: newPhone, updated_at: new Date().toISOString() })
      .eq('id', req.user.id);

    if (updErr) throw updErr;

    const { data: updated, error: refErr } = await supabase
      .from('users')
      .select('*, departments(name)')
      .eq('id', req.user.id)
      .maybeSingle();

    if (refErr) throw refErr;
    const formatted = {
      ...updated,
      department_name: updated.departments ? updated.departments.name : null,
    };
    delete formatted.password_hash;
    delete formatted.departments;

    res.json({ message: 'Profil berhasil diperbarui.', user: formatted });
  } catch (err) {
    console.error('Profile update error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

module.exports = router;
