const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const { supabase } = require('../config/database');
const { authenticateToken, requireAdmin } = require('../middleware/auth');

function formatUserRow(u) {
  if (!u) return null;
  const copy = {
    ...u,
    department_name: u.departments ? u.departments.name : null,
    status: u.is_active === 1 ? 'active' : 'inactive',
  };
  delete copy.password_hash;
  delete copy.departments;
  return copy;
}

// GET /api/users
router.get('/', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { department, role, status, search, page = 1, limit = 100 } = req.query;

    let q = supabase
      .from('users')
      .select('id, employee_id, name, email, role, position, phone, avatar, is_active, created_at, department_id, telegram_chat_id, telegram_username, salary_system, rate_per_account, base_salary, daily_target, target_bonus, payroll_period, period_start_day, pay_date, departments(name)');

    if (department) q = q.eq('department_id', department);
    if (role) q = q.eq('role', role);
    if (status !== undefined && status !== '') {
      q = q.eq('is_active', status === 'active' ? 1 : 0);
    }

    const { data, error } = await q.order('id', { ascending: true });
    if (error) throw error;

    let filtered = (data || []).map(formatUserRow);
    if (search) {
      const s = search.toLowerCase();
      filtered = filtered.filter(u =>
        (u.name && u.name.toLowerCase().includes(s)) ||
        (u.email && u.email.toLowerCase().includes(s)) ||
        (u.employee_id && u.employee_id.toLowerCase().includes(s))
      );
    }

    const total = filtered.length;
    const offset = (parseInt(page) - 1) * parseInt(limit);
    const paginated = filtered.slice(offset, offset + parseInt(limit));

    res.json({
      users: paginated,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit)),
      },
    });
  } catch (err) {
    console.error('Get users error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// GET /api/users/:id/activities (Catatan khusus & log aktivitas untuk karyawan terpilih atau diri sendiri)
router.get('/:id/activities', authenticateToken, async (req, res) => {
  try {
    const userId = req.params.id === 'me' ? req.user.id : parseInt(req.params.id, 10);
    if (req.user.role !== 'admin' && req.user.id !== userId) {
      return res.status(403).json({ error: 'Akses ditolak.' });
    }

    const { data: empRow, error: empErr } = await supabase
      .from('users')
      .select('id, employee_id, name, email, phone, avatar, position, salary_system, rate_per_account, base_salary, daily_target, target_bonus, payroll_period, is_active, department_id, departments(name)')
      .eq('id', userId)
      .maybeSingle();

    if (empErr) throw empErr;
    if (!empRow) return res.status(404).json({ error: 'Karyawan tidak ditemukan.' });

    const employee = formatUserRow(empRow);

    const [attRes, notesRes, leavesRes] = await Promise.all([
      supabase
        .from('attendance')
        .select('id, date, clock_in, clock_out, status, work_hours, overtime_hours, accounts_created, rate_per_account, daily_earnings, work_report, notes, payment_status, approval_status, created_at')
        .eq('user_id', userId)
        .order('date', { ascending: false }),
      supabase
        .from('employee_notes')
        .select('id, note, category, author_name, created_at')
        .eq('user_id', userId)
        .order('created_at', { ascending: false }),
      supabase
        .from('leave_requests')
        .select('id, start_date, end_date, type, reason, status')
        .eq('user_id', userId)
        .order('start_date', { ascending: false }),
    ]);

    const attendances = attRes.data || [];
    const adminNotes = notesRes.data || [];
    const leaves = leavesRes.data || [];

    let totalAccounts = 0;
    let totalEarnings = 0;
    let totalWorkHours = 0;
    let daysPresent = 0;

    attendances.forEach(a => {
      const acc = a.accounts_created || 0;
      const rate = a.rate_per_account || employee.rate_per_account || 500;
      const earn = (a.daily_earnings !== undefined && a.daily_earnings !== null && a.daily_earnings > 0)
        ? a.daily_earnings
        : (acc * rate);

      totalAccounts += acc;
      totalEarnings += earn;
      totalWorkHours += (a.work_hours || 0);
      if (a.status === 'present' || a.status === 'late' || a.clock_in) daysPresent++;
    });

    res.json({
      employee,
      stats: {
        total_days_present: daysPresent,
        total_accounts_created: totalAccounts,
        total_accumulated_wages: totalEarnings,
        total_work_hours: Math.round(totalWorkHours * 10) / 10,
        average_accounts_per_day: daysPresent > 0 ? Math.round((totalAccounts / daysPresent) * 10) / 10 : 0,
      },
      work_reports: attendances,
      admin_notes: adminNotes,
      leaves,
    });
  } catch (err) {
    console.error('Get user activities error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan saat memuat aktivitas karyawan.' });
  }
});

// GET /api/users/:id
router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const { data: row, error } = await supabase
      .from('users')
      .select('*, departments(name)')
      .eq('id', req.params.id)
      .maybeSingle();

    if (error) throw error;
    if (!row) return res.status(404).json({ error: 'Karyawan tidak ditemukan.' });
    res.json({ user: formatUserRow(row) });
  } catch (err) {
    console.error('Get user error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// POST /api/users
router.post('/', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const {
      employee_id, name, email, password, role, department_id, position, phone,
      salary_system = 'per_account',
      rate_per_account = 500,
      base_salary = 0,
      daily_target = 0,
      target_bonus = 0,
      payroll_period = 'bulanan',
      period_start_day = 1,
      pay_date = '25',
    } = req.body;

    if (!employee_id || !name || !email || !password) {
      return res.status(400).json({ error: 'ID Karyawan, nama, email, dan kata sandi wajib diisi.' });
    }

    const [{ data: byEmail }, { data: byEmpId }] = await Promise.all([
      supabase.from('users').select('id').eq('email', email).limit(1),
      supabase.from('users').select('id').eq('employee_id', employee_id).limit(1),
    ]);

    if ((byEmail && byEmail.length > 0) || (byEmpId && byEmpId.length > 0)) {
      return res.status(400).json({ error: 'Email atau ID Karyawan sudah terdaftar.' });
    }

    const password_hash = bcrypt.hashSync(password, 10);
    const { data: inserted, error: insErr } = await supabase
      .from('users')
      .insert({
        employee_id,
        name,
        email,
        password_hash,
        role: role || 'employee',
        department_id: department_id || null,
        position: position || null,
        phone: phone || null,
        salary_system,
        rate_per_account: parseInt(rate_per_account) || 500,
        base_salary: parseInt(base_salary) || 0,
        daily_target: parseInt(daily_target) || 0,
        target_bonus: parseInt(target_bonus) || 0,
        payroll_period: payroll_period || 'bulanan',
        period_start_day: parseInt(period_start_day) || 1,
        pay_date: String(pay_date || '25'),
        is_active: 1,
      })
      .select()
      .single();

    if (insErr) throw insErr;
    res.status(201).json({ message: 'Karyawan berhasil ditambahkan.', user: formatUserRow(inserted) });
  } catch (err) {
    console.error('Create user error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// PUT /api/users/:id
router.put('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const {
      employee_id, name, email, role, department_id, position, phone, is_active, status, password,
      salary_system, rate_per_account, base_salary, daily_target, target_bonus,
      payroll_period, period_start_day, pay_date,
    } = req.body;
    const userId = req.params.id;

    const { data: user, error: fetchErr } = await supabase
      .from('users')
      .select('*')
      .eq('id', userId)
      .maybeSingle();

    if (fetchErr) throw fetchErr;
    if (!user) return res.status(404).json({ error: 'Karyawan tidak ditemukan.' });

    let activeVal = user.is_active;
    if (is_active !== undefined) activeVal = is_active ? 1 : 0;
    else if (status !== undefined) activeVal = status === 'active' ? 1 : 0;

    const updatePayload = {
      employee_id: employee_id || user.employee_id,
      name: name || user.name,
      email: email || user.email,
      role: role || user.role,
      department_id: department_id !== undefined ? (department_id || null) : user.department_id,
      position: position !== undefined ? position : user.position,
      phone: phone !== undefined ? phone : user.phone,
      salary_system: salary_system !== undefined ? salary_system : (user.salary_system || 'per_account'),
      rate_per_account: rate_per_account !== undefined ? parseInt(rate_per_account) : (user.rate_per_account || 500),
      base_salary: base_salary !== undefined ? parseInt(base_salary) : (user.base_salary || 0),
      daily_target: daily_target !== undefined ? parseInt(daily_target) : (user.daily_target || 0),
      target_bonus: target_bonus !== undefined ? parseInt(target_bonus) : (user.target_bonus || 0),
      payroll_period: payroll_period !== undefined ? payroll_period : (user.payroll_period || 'bulanan'),
      period_start_day: period_start_day !== undefined ? parseInt(period_start_day) : (user.period_start_day || 1),
      pay_date: pay_date !== undefined ? String(pay_date) : (user.pay_date || '25'),
      is_active: activeVal,
      updated_at: new Date().toISOString(),
    };

    if (password && password.trim().length > 0) {
      updatePayload.password_hash = bcrypt.hashSync(password, 10);
    }

    const { error: updErr } = await supabase.from('users').update(updatePayload).eq('id', userId);
    if (updErr) throw updErr;

    const { data: updated } = await supabase
      .from('users')
      .select('*, departments(name)')
      .eq('id', userId)
      .maybeSingle();

    res.json({ message: 'Data karyawan berhasil diupdate.', user: formatUserRow(updated) });
  } catch (err) {
    console.error('Update user error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// POST /api/users/:id/notes (Tambah catatan khusus aktivitas oleh Admin)
router.post('/:id/notes', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const userId = parseInt(req.params.id, 10);
    const { note, category = 'aktivitas' } = req.body;
    if (!note || !note.trim()) {
      return res.status(400).json({ error: 'Catatan tidak boleh kosong.' });
    }

    const { data: employee, error: eErr } = await supabase
      .from('users')
      .select('id, name')
      .eq('id', userId)
      .maybeSingle();

    if (eErr) throw eErr;
    if (!employee) return res.status(404).json({ error: 'Karyawan tidak ditemukan.' });

    const { data: inserted, error: insErr } = await supabase
      .from('employee_notes')
      .insert({
        user_id: userId,
        author_id: req.user.id,
        author_name: req.user.name || 'Admin',
        note: note.trim(),
        category,
      })
      .select()
      .single();

    if (insErr) throw insErr;
    res.status(201).json({ message: 'Catatan khusus berhasil ditambahkan.', note: inserted });
  } catch (err) {
    console.error('Add note error:', err);
    res.status(500).json({ error: 'Gagal menyimpan catatan khusus.' });
  }
});

// DELETE /api/users/:id/notes/:noteId
router.delete('/:id/notes/:noteId', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { id, noteId } = req.params;
    const { error } = await supabase
      .from('employee_notes')
      .delete()
      .eq('id', noteId)
      .eq('user_id', id);

    if (error) throw error;
    res.json({ message: 'Catatan berhasil dihapus.' });
  } catch (err) {
    console.error('Delete note error:', err);
    res.status(500).json({ error: 'Gagal menghapus catatan.' });
  }
});

// DELETE /api/users/:id - Permanent delete
router.delete('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const userId = parseInt(req.params.id, 10);
    if (userId === req.user.id) {
      return res.status(400).json({ error: 'Tidak dapat menghapus akun admin yang sedang Anda gunakan.' });
    }

    const { data: user, error: uErr } = await supabase
      .from('users')
      .select('id, name')
      .eq('id', userId)
      .maybeSingle();

    if (uErr) throw uErr;
    if (!user) return res.status(404).json({ error: 'Karyawan tidak ditemukan.' });

    await Promise.all([
      supabase.from('attendance').delete().eq('user_id', userId),
      supabase.from('tasks').delete().eq('assigned_to', userId),
      supabase.from('leave_requests').delete().eq('user_id', userId),
      supabase.from('notifications').delete().eq('user_id', userId),
      supabase.from('employee_notes').delete().eq('user_id', userId),
    ]);

    const { error: delErr } = await supabase.from('users').delete().eq('id', userId);
    if (delErr) throw delErr;

    res.json({ message: `Karyawan "${user.name}" berhasil dihapus.` });
  } catch (err) {
    console.error('Delete user error:', err);
    res.status(500).json({ error: 'Gagal menghapus karyawan dari database.' });
  }
});

module.exports = router;
