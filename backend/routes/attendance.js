const express = require('express');
const router = express.Router();
const { supabase } = require('../config/database');
const { authenticateToken, requireAdmin } = require('../middleware/auth');
const upload = require('../middleware/upload');
const { getWIB, getWIBDate } = require('../config/timezone');

/** Returns YYYY-MM-DD for yesterday in WIB relative to a given YYYY-MM-DD date string. */
function getPreviousDateStr(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d - 1));
  return dt.toISOString().split('T')[0];
}

/** Calculate hours worked between HH:MM strings, handling midnight rollover. */
function calcWorkHours(clockIn, clockOut) {
  if (!clockIn || !clockOut) return 0;
  const [inH, inM] = clockIn.split(':').map(Number);
  const [outH, outM] = clockOut.split(':').map(Number);
  let diffMinutes = (outH * 60 + outM) - (inH * 60 + inM);
  if (diffMinutes < 0) diffMinutes += 24 * 60;
  return Math.max(0, Math.round((diffMinutes / 60) * 100) / 100);
}

/** Load a key-value map of settings from Supabase. */
async function getSettingsMap() {
  const { data } = await supabase.from('settings').select('key, value');
  const map = {};
  (data || []).forEach(r => { map[r.key] = r.value; });
  return map;
}

// POST /api/attendance/clock-in (Instant, GPS removed)
router.post('/clock-in', authenticateToken, upload.single('photo'), async (req, res) => {
  try {
    const userId = req.user.id;
    const wib = getWIB();
    const today = (req.body.client_date && /^\d{4}-\d{2}-\d{2}$/.test(req.body.client_date)) ? req.body.client_date : wib.date;
    const currentTime = (req.body.client_time && /^([01]\d|2[0-3]):[0-5]\d$/.test(req.body.client_time)) ? req.body.client_time : wib.time;

    const [{ data: existing, error: exErr }, settings, { data: userRow }] = await Promise.all([
      supabase.from('attendance').select('*').eq('user_id', userId).eq('date', today).maybeSingle(),
      getSettingsMap(),
      supabase.from('users').select('rate_per_account').eq('id', userId).maybeSingle(),
    ]);

    if (exErr) throw exErr;
    if (existing && existing.clock_in) {
      return res.status(400).json({ error: 'Anda sudah mencatat kehadiran masuk hari ini.' });
    }

    const { notes } = req.body;
    const photo = req.file ? `/uploads/attendance/${req.file.filename}` : null;

    const startTime = settings.work_start || '08:00';
    const toleranceMin = settings.late_tolerance ? parseInt(settings.late_tolerance, 10) : 15;

    let status = 'present';
    const [startH, startM] = startTime.split(':').map(Number);
    const [curH, curM] = currentTime.split(':').map(Number);
    if (curH * 60 + curM > startH * 60 + startM + toleranceMin) status = 'late';

    const payload = {
      user_id: userId,
      date: today,
      clock_in: currentTime,
      clock_in_photo: photo,
      status,
      rate_per_account: (userRow && userRow.rate_per_account) ? parseInt(userRow.rate_per_account, 10) : 500,
      notes: notes || null,
    };

    const { error: saveErr } = existing
      ? await supabase.from('attendance').update(payload).eq('id', existing.id)
      : await supabase.from('attendance').insert(payload);

    if (saveErr) throw saveErr;

    res.json({
      message: `Presensi masuk berhasil! Status: ${status === 'late' ? 'Terlambat' : 'Tepat Waktu'} (${currentTime} WIB)`,
      data: { time: currentTime, status, date: today },
    });
  } catch (err) {
    console.error('Clock-in error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server saat mencatat kehadiran.' });
  }
});

// POST /api/attendance/clock-out (Instant, GPS removed)
router.post('/clock-out', authenticateToken, upload.single('photo'), async (req, res) => {
  try {
    const userId = req.user.id;
    const wib = getWIB();
    const today = (req.body.client_date && /^\d{4}-\d{2}-\d{2}$/.test(req.body.client_date)) ? req.body.client_date : wib.date;
    const yesterday = getPreviousDateStr(today);
    const currentTime = (req.body.client_time && /^([01]\d|2[0-3]):[0-5]\d$/.test(req.body.client_time)) ? req.body.client_time : wib.time;

    const [{ data: todayRow, error: tErr }, settings, { data: user }] = await Promise.all([
      supabase.from('attendance').select('*').eq('user_id', userId).eq('date', today).maybeSingle(),
      getSettingsMap(),
      supabase.from('users').select('name, salary_system, rate_per_account, base_salary, daily_target, target_bonus').eq('id', userId).maybeSingle(),
    ]);

    if (tErr) throw tErr;

    let existing = todayRow;
    // Allow closing an unclosed overnight shift strictly from yesterday
    if (!existing || !existing.clock_in) {
      const { data: yesterdayRow, error: yErr } = await supabase
        .from('attendance')
        .select('*')
        .eq('user_id', userId)
        .eq('date', yesterday)
        .is('clock_out', null)
        .maybeSingle();
      if (yErr) throw yErr;
      if (yesterdayRow && yesterdayRow.clock_in) {
        existing = yesterdayRow;
      } else {
        return res.status(400).json({ error: 'Anda belum mencatat jam masuk hari ini.' });
      }
    }

    if (existing.clock_out) {
      return res.status(400).json({ error: 'Anda sudah mencatat jam pulang hari ini.' });
    }

    const ratePerAccount = (user && user.rate_per_account) ? parseInt(user.rate_per_account, 10) : 500;
    const { notes, work_report, accounts_created } = req.body;
    const photo = req.file ? `/uploads/attendance/${req.file.filename}` : null;
    const accountsCount = (accounts_created !== undefined && accounts_created !== null && accounts_created !== '')
      ? Math.max(0, parseInt(accounts_created, 10) || 0)
      : 0;
    const reportNotes = (work_report !== undefined && work_report !== null && String(work_report).trim() !== '')
      ? String(work_report).trim()
      : (notes || null);

    const workHours = calcWorkHours(existing.clock_in, currentTime);

    const endTime = settings.work_end || '17:00';
    const [outH, outM] = currentTime.split(':').map(Number);
    const [endH, endM] = endTime.split(':').map(Number);
    const overtimeHours = Math.round(Math.max(0, (outH * 60 + outM) - (endH * 60 + endM)) / 60 * 100) / 100;

    const dailyEarnings = accountsCount * ratePerAccount;

    const { error: updErr } = await supabase
      .from('attendance')
      .update({
        clock_out: currentTime,
        clock_out_photo: photo,
        work_hours: workHours,
        overtime_hours: overtimeHours,
        accounts_created: accountsCount,
        rate_per_account: ratePerAccount,
        daily_earnings: dailyEarnings,
        work_report: reportNotes,
        notes: notes || existing.notes || null,
      })
      .eq('id', existing.id);

    if (updErr) throw updErr;

    res.json({
      message: `Presensi pulang & laporan (${accountsCount} akun) berhasil dicatat! Pendapatan sementara hari ini: Rp${dailyEarnings.toLocaleString('id-ID')}`,
      data: {
        employee_name: user ? user.name : req.user.name,
        date: existing.date,
        clock_in: existing.clock_in,
        clock_out: currentTime,
        work_hours: workHours,
        overtime_hours: overtimeHours,
        accounts_created: accountsCount,
        rate_per_account: ratePerAccount,
        daily_earnings: dailyEarnings,
        work_report: reportNotes,
      },
    });
  } catch (err) {
    console.error('Clock-out error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server saat mencatat jam pulang.' });
  }
});

// GET /api/attendance/today
router.get('/today', authenticateToken, async (req, res) => {
  try {
    const today = req.query.date || getWIBDate();
    const yesterday = getPreviousDateStr(today);

    const [{ data: user }, { data: todayRow }, { data: adminNotes }] = await Promise.all([
      supabase.from('users').select('name, rate_per_account, daily_target, salary_system').eq('id', req.user.id).maybeSingle(),
      supabase.from('attendance').select('*').eq('user_id', req.user.id).eq('date', today).maybeSingle(),
      supabase.from('employee_notes').select('id, note, category, author_name, created_at').eq('user_id', req.user.id).order('created_at', { ascending: false }).limit(5),
    ]);

    let activeRow = todayRow;
    if (!activeRow) {
      const { data: yesterdayRow } = await supabase
        .from('attendance')
        .select('*')
        .eq('user_id', req.user.id)
        .eq('date', yesterday)
        .is('clock_out', null)
        .maybeSingle();
      if (yesterdayRow) activeRow = yesterdayRow;
    }

    const userRate = (user && user.rate_per_account) ? user.rate_per_account : 500;
    const userName = (user && user.name) ? user.name : req.user.name;

    const attendance = activeRow ? {
      ...activeRow,
      default_rate: userRate,
      daily_target: user?.daily_target || 0,
      salary_system: user?.salary_system || 'per_account',
      user_name: userName,
    } : null;

    res.json({
      attendance,
      user_rate: userRate,
      user_name: userName,
      user_target: user ? user.daily_target : 0,
      admin_notes: adminNotes || [],
    });
  } catch (err) {
    console.error('Get today error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// GET /api/attendance/history
router.get('/history', authenticateToken, async (req, res) => {
  try {
    const { month, year, page = 1, limit = 31 } = req.query;

    let q = supabase.from('attendance').select('*').eq('user_id', req.user.id);
    if (month && year) {
      const prefix = `${year}-${String(month).padStart(2, '0')}`;
      q = q.gte('date', `${prefix}-01`).lte('date', `${prefix}-31`);
    }

    const offset = (parseInt(page) - 1) * parseInt(limit);
    const { data, error } = await q
      .order('date', { ascending: false })
      .range(offset, offset + parseInt(limit) - 1);

    if (error) throw error;
    res.json({ attendance: data || [] });
  } catch (err) {
    console.error('Get history error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// GET /api/attendance/all (Admin)
router.get('/all', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { date, department, status, search, page = 1, limit = 100 } = req.query;

    let q = supabase.from('attendance').select('*');
    if (date) q = q.eq('date', date);
    if (status) q = q.eq('status', status);

    const [attRes, empRes] = await Promise.all([
      q.order('date', { ascending: false }).order('clock_in', { ascending: false }),
      supabase.from('users').select('id, employee_id, name, avatar, department_id, departments(name)'),
    ]);

    if (attRes.error) throw attRes.error;

    const empMap = {};
    (empRes.data || []).forEach(e => { empMap[e.id] = e; });

    let filtered = (attRes.data || []).map(a => {
      const e = empMap[a.user_id] || {};
      return {
        ...a,
        name: e.name || 'Karyawan',
        employee_id: e.employee_id || '-',
        avatar: e.avatar || null,
        department_name: e.departments ? e.departments.name : '-',
        department_id: e.department_id,
      };
    });

    if (department) filtered = filtered.filter(f => String(f.department_id) === String(department));
    if (search) {
      const sLower = search.toLowerCase();
      filtered = filtered.filter(f =>
        (f.name && f.name.toLowerCase().includes(sLower)) ||
        (f.employee_id && f.employee_id.toLowerCase().includes(sLower))
      );
    }

    const offset = (parseInt(page) - 1) * parseInt(limit);
    const paginated = filtered.slice(offset, offset + parseInt(limit));

    res.json({
      attendance: paginated,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total: filtered.length,
        pages: Math.ceil(filtered.length / parseInt(limit)),
      },
    });
  } catch (err) {
    console.error('Get all attendance error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// GET /api/attendance/summary (Dashboard Admin - sesuai spek Dashboard Absensi ENHA)
router.get('/summary', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const today = req.query.date || getWIBDate();
    const currentMonth = today.substring(0, 7);

    const [empRes, todayAttRes, leaveRes, monthAttRes] = await Promise.all([
      supabase
        .from('users')
        .select('id, employee_id, name, email, position, phone, avatar, rate_per_account, salary_system, daily_target, department_id, departments(name)')
        .eq('role', 'employee')
        .eq('is_active', 1)
        .order('name', { ascending: true }),
      supabase.from('attendance').select('*').eq('date', today),
      supabase
        .from('leave_requests')
        .select('user_id, type, reason')
        .eq('status', 'approved')
        .lte('start_date', today)
        .gte('end_date', today),
      supabase
        .from('attendance')
        .select('work_hours, overtime_hours, accounts_created, daily_earnings')
        .gte('date', `${currentMonth}-01`)
        .lte('date', `${currentMonth}-31`)
        .not('work_hours', 'is', null),
    ]);

    if (empRes.error) throw empRes.error;
    if (todayAttRes.error) throw todayAttRes.error;

    const employees = empRes.data || [];
    const todayAttendances = todayAttRes.data || [];
    const todayLeaves = leaveRes.data || [];
    const monthAttendances = monthAttRes.data || [];

    const attMap = {};
    todayAttendances.forEach(a => { attMap[a.user_id] = a; });

    const leaveMap = {};
    todayLeaves.forEach(l => { leaveMap[l.user_id] = l; });

    let startedCount = 0;
    let finishedCount = 0;
    let notStartedCount = 0;
    let workingNowCount = 0;
    let absentCount = 0;
    let leaveCount = 0;
    let totalAccountsToday = 0;
    let totalEarningsToday = 0;

    const employeeList = employees.map(emp => {
      const deptName = emp.departments ? emp.departments.name : null;
      const att = attMap[emp.id];
      const leave = leaveMap[emp.id];

      if (leave) {
        leaveCount++;
        return {
          id: emp.id,
          employee_id: emp.employee_id,
          name: emp.name,
          department_name: deptName,
          position: emp.position,
          status: 'leave',
          status_label: 'Izin',
          status_color: '#f97316',
          status_dot: '🟠',
          clock_in: '-',
          clock_out: '-',
          work_hours: 0,
          accounts_created: 0,
          rate_per_account: emp.rate_per_account || 500,
          daily_earnings: 0,
          work_report: leave.reason || 'Izin/Cuti disetujui',
        };
      }

      if (att) {
        let status = 'not_started';
        let statusLabel = 'Belum mulai';
        let statusColor = '#eab308';
        let statusDot = '🟡';

        if (att.status === 'absent') {
          status = 'absent';
          statusLabel = 'Tidak hadir';
          statusColor = '#ef4444';
          statusDot = '🔴';
          absentCount++;
        } else if (att.clock_in && att.clock_out) {
          status = 'finished';
          statusLabel = 'Sudah selesai';
          statusColor = '#3b82f6';
          statusDot = '🔵';
          startedCount++;
          finishedCount++;
        } else if (att.clock_in && !att.clock_out) {
          status = 'working';
          statusLabel = 'Sedang bekerja';
          statusColor = '#22c55e';
          statusDot = '🟢';
          startedCount++;
          workingNowCount++;
        } else {
          notStartedCount++;
        }

        const acc = att.accounts_created || 0;
        const rate = att.rate_per_account || emp.rate_per_account || 500;
        const earnings = (att.daily_earnings !== undefined && att.daily_earnings !== null && att.daily_earnings > 0)
          ? att.daily_earnings
          : (acc * rate);

        totalAccountsToday += acc;
        totalEarningsToday += earnings;

        return {
          id: emp.id,
          attendance_id: att.id,
          employee_id: emp.employee_id,
          name: emp.name,
          department_name: deptName,
          position: emp.position,
          status,
          status_label: statusLabel,
          status_color: statusColor,
          status_dot: statusDot,
          clock_in: att.clock_in || '-',
          clock_out: att.clock_out || '-',
          work_hours: att.work_hours || 0,
          accounts_created: acc,
          rate_per_account: rate,
          daily_earnings: earnings,
          work_report: att.work_report || '',
        };
      }

      notStartedCount++;
      return {
        id: emp.id,
        employee_id: emp.employee_id,
        name: emp.name,
        department_name: deptName,
        position: emp.position,
        status: 'not_started',
        status_label: 'Belum mulai',
        status_color: '#eab308',
        status_dot: '🟡',
        clock_in: '-',
        clock_out: '-',
        work_hours: 0,
        accounts_created: 0,
        rate_per_account: emp.rate_per_account || 500,
        daily_earnings: 0,
        work_report: '',
      };
    });

    const totalWorkHours = monthAttendances.reduce((s, r) => s + (r.work_hours || 0), 0);
    const avgWorkHours = monthAttendances.length > 0 ? Math.round((totalWorkHours / monthAttendances.length) * 10) / 10 : 0;
    const totalOvertime = Math.round(monthAttendances.reduce((s, r) => s + (r.overtime_hours || 0), 0) * 10) / 10;
    const totalMonthAccounts = monthAttendances.reduce((s, r) => s + (r.accounts_created || 0), 0);
    const totalMonthEarnings = monthAttendances.reduce((s, r) => s + (r.daily_earnings || 0), 0);

    res.json({
      dashboard: {
        total_karyawan: employees.length,
        sudah_mulai_kerja: startedCount,
        sudah_selesai_kerja: finishedCount,
        belum_mulai_kerja: notStartedCount,
        sedang_bekerja: workingNowCount,
        tidak_hadir: absentCount,
        izin: leaveCount,
        total_akun_selesai_hari_ini: totalAccountsToday,
        total_estimasi_upah_hari_ini: totalEarningsToday,
      },
      employees: employeeList,
      today: {
        total_employees: employees.length,
        present: workingNowCount + finishedCount,
        late: 0,
        absent: absentCount,
        leave: leaveCount,
        total_accounts: totalAccountsToday,
      },
      this_month: {
        avg_work_hours: avgWorkHours,
        total_overtime: totalOvertime,
        total_accounts: totalMonthAccounts,
        total_earnings: totalMonthEarnings,
      },
    });
  } catch (err) {
    console.error('Summary error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// GET /api/attendance/monthly-recap (Rekap Bulanan & Penggajian - Gambar 2)
router.get('/monthly-recap', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { month, user_id, department_id } = req.query;
    const targetMonth = month || getWIBDate().substring(0, 7);

    let empQ = supabase
      .from('users')
      .select('id, employee_id, name, email, position, phone, salary_system, rate_per_account, base_salary, daily_target, target_bonus, department_id, departments(name)')
      .eq('role', 'employee')
      .eq('is_active', 1)
      .order('name', { ascending: true });

    if (user_id) empQ = empQ.eq('id', user_id);
    if (department_id) empQ = empQ.eq('department_id', department_id);

    const [empRes, attRes, leaveRes] = await Promise.all([
      empQ,
      supabase
        .from('attendance')
        .select('*')
        .gte('date', `${targetMonth}-01`)
        .lte('date', `${targetMonth}-31`)
        .order('date', { ascending: true }),
      supabase
        .from('leave_requests')
        .select('*')
        .eq('status', 'approved')
        .lte('start_date', `${targetMonth}-31`)
        .gte('end_date', `${targetMonth}-01`),
    ]);

    if (empRes.error) throw empRes.error;
    if (attRes.error) throw attRes.error;

    const employees = empRes.data || [];
    const attendances = attRes.data || [];
    const leaves = leaveRes.data || [];

    const employeeRecaps = employees.map(emp => {
      const empAtt = attendances.filter(a => a.user_id === emp.id);
      const empLeaves = leaves.filter(l => l.user_id === emp.id);

      const presentRecords = empAtt.filter(a => a.status === 'present' || a.status === 'late' || (a.clock_in && a.status !== 'absent'));
      const daysPresent = presentRecords.length;
      const daysLeave = empLeaves.length;
      const daysAbsent = empAtt.filter(a => a.status === 'absent').length;

      let totalAccounts = 0;
      let totalWages = 0;
      let hasUnpaid = false;

      const records = empAtt.map(a => {
        const acc = a.accounts_created || 0;
        const rate = a.rate_per_account || emp.rate_per_account || 500;
        const earnings = (a.daily_earnings !== undefined && a.daily_earnings !== null && a.daily_earnings > 0)
          ? a.daily_earnings
          : (acc * rate);

        totalAccounts += acc;
        totalWages += earnings;
        if (a.payment_status !== 'paid') hasUnpaid = true;

        return {
          id: a.id,
          date: a.date,
          clock_in: a.clock_in || '-',
          clock_out: a.clock_out || '-',
          work_hours: a.work_hours || 0,
          overtime_hours: a.overtime_hours || 0,
          status: a.status,
          accounts_created: acc,
          rate_per_account: rate,
          daily_earnings: earnings,
          payment_status: a.payment_status || 'unpaid',
          work_report: a.work_report || '',
        };
      });

      let bonusEarned = 0;
      if (emp.salary_system === 'fixed_bonus' || (emp.target_bonus && emp.target_bonus > 0)) {
        if (emp.daily_target && totalAccounts >= (emp.daily_target * Math.max(1, daysPresent))) {
          bonusEarned = emp.target_bonus;
          totalWages += bonusEarned;
        }
      }

      const paymentStatus = (records.length > 0 && !hasUnpaid) ? 'Sudah dibayar' : 'Belum dibayar';

      return {
        user_id: emp.id,
        employee_id: emp.employee_id,
        name: emp.name,
        department_name: emp.departments ? emp.departments.name : '-',
        position: emp.position || 'Karyawan',
        phone: emp.phone || '-',
        salary_system: emp.salary_system || 'per_account',
        rate_per_account: emp.rate_per_account || 500,
        base_salary: emp.base_salary || 0,
        daily_target: emp.daily_target || 0,
        target_bonus: emp.target_bonus || 0,
        bonus_earned: bonusEarned,
        days_present: daysPresent,
        days_leave: daysLeave,
        days_absent: daysAbsent,
        total_accounts: totalAccounts,
        total_wages: totalWages,
        payment_status: paymentStatus,
        records,
      };
    });

    const totalWorkingDays = new Set(attendances.map(a => a.date)).size || 25;
    const totalHadir = employeeRecaps.reduce((sum, e) => sum + e.days_present, 0);
    const totalIzin = employeeRecaps.reduce((sum, e) => sum + e.days_leave, 0);
    const totalAkun = employeeRecaps.reduce((sum, e) => sum + e.total_accounts, 0);
    const totalUpah = employeeRecaps.reduce((sum, e) => sum + e.total_wages, 0);
    const allPaid = employeeRecaps.length > 0 && employeeRecaps.every(e => e.payment_status === 'Sudah dibayar');

    res.json({
      month: targetMonth,
      summary: {
        total_hari_kerja: `${totalWorkingDays} hari`,
        total_hadir: `${totalHadir} hari`,
        total_izin: `${totalIzin} hari`,
        total_akun_selesai: `${totalAkun} akun`,
        total_upah: `Rp${totalUpah.toLocaleString('id-ID')}`,
        total_upah_raw: totalUpah,
        status_pembayaran: allPaid ? 'Sudah dibayar' : 'Belum dibayar',
      },
      employees: employeeRecaps,
    });
  } catch (err) {
    console.error('Monthly recap error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// PUT /api/attendance/payment-status (Tandai Lunas / Belum Dibayar)
router.put('/payment-status', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { user_id, month, status = 'paid' } = req.body;
    if (!month) return res.status(400).json({ error: 'Bulan wajib disertakan.' });

    let q = supabase
      .from('attendance')
      .update({ payment_status: status })
      .gte('date', `${month}-01`)
      .lte('date', `${month}-31`);

    if (user_id) q = q.eq('user_id', user_id);

    const { error } = await q;
    if (error) throw error;

    res.json({ message: `Status pembayaran bulan ${month} berhasil diperbarui menjadi "${status}".` });
  } catch (err) {
    console.error('Payment status error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

// PUT /api/attendance/:id (Mekanisme Koreksi Presensi oleh Admin)
router.put('/:id', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const attId = req.params.id;
    const { data: existing, error: fetchErr } = await supabase
      .from('attendance')
      .select('*')
      .eq('id', attId)
      .maybeSingle();

    if (fetchErr) throw fetchErr;
    if (!existing) return res.status(404).json({ error: 'Data absensi tidak ditemukan.' });

    const {
      clock_in, clock_out, status, accounts_created, rate_per_account,
      work_report, notes, payment_status, approval_status,
    } = req.body;

    const newClockIn = clock_in !== undefined ? clock_in : existing.clock_in;
    const newClockOut = clock_out !== undefined ? clock_out : existing.clock_out;
    const newStatus = status !== undefined ? status : existing.status;
    const newAccounts = accounts_created !== undefined ? parseInt(accounts_created, 10) || 0 : (existing.accounts_created || 0);
    const newRate = rate_per_account !== undefined ? parseInt(rate_per_account, 10) || 500 : (existing.rate_per_account || 500);
    const newEarnings = newAccounts * newRate;
    const newReport = work_report !== undefined ? work_report : existing.work_report;
    const newNotes = notes !== undefined ? notes : existing.notes;
    const newPayStatus = payment_status !== undefined ? payment_status : (existing.payment_status || 'unpaid');
    const newApproval = approval_status !== undefined ? approval_status : (existing.approval_status || 'approved');

    const workHours = (newClockIn && newClockOut)
      ? calcWorkHours(newClockIn, newClockOut)
      : (existing.work_hours || 0);

    const { data: updated, error: updErr } = await supabase
      .from('attendance')
      .update({
        clock_in: newClockIn,
        clock_out: newClockOut,
        status: newStatus,
        work_hours: workHours,
        accounts_created: newAccounts,
        rate_per_account: newRate,
        daily_earnings: newEarnings,
        work_report: newReport,
        notes: newNotes,
        payment_status: newPayStatus,
        approval_status: newApproval,
      })
      .eq('id', attId)
      .select()
      .single();

    if (updErr) throw updErr;
    res.json({ message: 'Koreksi absensi berhasil disimpan.', attendance: updated });
  } catch (err) {
    console.error('Update attendance error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server saat memperbarui absensi.' });
  }
});

// POST /api/attendance/manual (Admin Input Absensi Manual / Koreksi Darurat)
router.post('/manual', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { user_id, date, clock_in, clock_out, status = 'present', accounts_created = 0, rate_per_account, work_report, notes } = req.body;
    const targetUserId = parseInt(user_id, 10);
    if (!targetUserId || !date) {
      return res.status(400).json({ error: 'Karyawan dan tanggal wajib diisi.' });
    }

    const [{ data: user }, { data: existing }] = await Promise.all([
      supabase.from('users').select('rate_per_account').eq('id', targetUserId).maybeSingle(),
      supabase.from('attendance').select('id').eq('user_id', targetUserId).eq('date', date).maybeSingle(),
    ]);

    const rate = rate_per_account || (user ? user.rate_per_account : 500) || 500;
    const accounts = parseInt(accounts_created, 10) || 0;
    const earnings = accounts * rate;
    const workHours = (clock_in && clock_out) ? calcWorkHours(clock_in, clock_out) : 0;

    const { error } = await supabase.from('attendance').upsert({
      user_id: targetUserId,
      date,
      clock_in: clock_in || null,
      clock_out: clock_out || null,
      status,
      work_hours: workHours,
      accounts_created: accounts,
      rate_per_account: rate,
      daily_earnings: earnings,
      work_report: work_report || null,
      notes: notes || null,
      approval_status: 'approved',
      payment_status: 'unpaid',
    }, { onConflict: 'user_id,date' });

    if (error) throw error;
    return res.json({ message: existing ? 'Data absensi manual berhasil diperbarui.' : 'Absensi manual berhasil dicatat.' });
  } catch (err) {
    console.error('Manual attendance error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server saat menyimpan absensi manual.' });
  }
});

// GET /api/attendance/report (Admin Report)
router.get('/report', authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { start_date, end_date, department } = req.query;
    if (!start_date || !end_date) {
      return res.status(400).json({ error: 'start_date dan end_date wajib diisi.' });
    }

    const [attRes, empRes] = await Promise.all([
      supabase
        .from('attendance')
        .select('*')
        .gte('date', start_date)
        .lte('date', end_date)
        .order('date', { ascending: false }),
      supabase.from('users').select('id, name, employee_id, department_id, departments(name)'),
    ]);

    if (attRes.error) throw attRes.error;

    const empMap = {};
    (empRes.data || []).forEach(e => { empMap[e.id] = e; });

    let report = (attRes.data || []).map(a => {
      const e = empMap[a.user_id] || {};
      return {
        ...a,
        name: e.name || 'Karyawan',
        employee_id: e.employee_id || '-',
        department_id: e.department_id,
        department_name: e.departments ? e.departments.name : '-',
      };
    });

    if (department) {
      report = report.filter(r => String(r.department_id) === String(department));
    }

    report.sort((a, b) => {
      if (a.date !== b.date) return b.date.localeCompare(a.date);
      return (a.name || '').localeCompare(b.name || '');
    });

    const summary = {
      total_records: report.length,
      present: report.filter(r => r.status === 'present').length,
      late: report.filter(r => r.status === 'late').length,
      absent: report.filter(r => r.status === 'absent').length,
      leave: report.filter(r => r.status === 'leave').length,
      total_overtime: Math.round(report.reduce((sum, r) => sum + (r.overtime_hours || 0), 0) * 10) / 10,
      total_accounts: report.reduce((sum, r) => sum + (r.accounts_created || 0), 0),
    };

    res.json({ report, summary });
  } catch (err) {
    console.error('Report error:', err);
    res.status(500).json({ error: 'Terjadi kesalahan server.' });
  }
});

module.exports = router;
