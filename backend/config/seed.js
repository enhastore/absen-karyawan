const bcrypt = require('bcryptjs');
const { supabase } = require('./database');

let seededInProcess = false;

/**
 * Idempotent seed check for Supabase PostgreSQL.
 * Runs quickly and never overwrites existing user IDs or attendance data.
 */
async function seed() {
  if (!supabase || seededInProcess) return;

  try {
    // Fast check: if departments, users, and settings already exist, skip seeding
    const [deptRes, userRes, setRes] = await Promise.all([
      supabase.from('departments').select('id').limit(1),
      supabase.from('users').select('id').limit(1),
      supabase.from('settings').select('key').limit(1),
    ]);

    const hasDepts = deptRes.data && deptRes.data.length > 0;
    const hasUsers = userRes.data && userRes.data.length > 0;
    const hasSettings = setRes.data && setRes.data.length > 0;

    if (hasDepts && hasUsers && hasSettings) {
      seededInProcess = true;
      return;
    }

    if (!hasSettings) {
      await supabase.from('settings').upsert([
        { key: 'company_name', value: 'ENHA STORE - Ternak Akun & TikTok Affiliate', description: 'Nama usaha / operasional toko digital' },
        { key: 'work_start', value: '08:00', description: 'Jam mulai kerja' },
        { key: 'work_end', value: '17:00', description: 'Jam selesai kerja' },
        { key: 'late_tolerance', value: '15', description: 'Toleransi keterlambatan (menit)' },
        { key: 'require_photo', value: 'false', description: 'Wajib foto saat absen' },
      ], { onConflict: 'key' });
    }

    const { data: existingShifts } = await supabase.from('shifts').select('id').limit(1);
    if (!existingShifts || existingShifts.length === 0) {
      await supabase.from('shifts').insert([
        { name: 'Shift Pagi (Regular)', start_time: '08:00', end_time: '17:00', late_tolerance: 15, is_default: 1 },
        { name: 'Shift Siang', start_time: '11:00', end_time: '19:00', late_tolerance: 15, is_default: 0 },
        { name: 'Shift Sore / Malam', start_time: '15:00', end_time: '23:00', late_tolerance: 15, is_default: 0 },
      ]);
    }

    if (!hasDepts) {
      await supabase.from('departments').upsert([
        { id: 1, name: 'Manage Account', description: 'Pengelolaan dan pemeliharaan akun TikTok secara berkala untuk mempersiapkan akun agar memenuhi persyaratan aktivasi TikTok Shop Affiliate.' },
        { id: 2, name: 'Creating Multiple Accounts', description: 'Membuat dan menyiapkan akun TikTok dalam jumlah banyak setiap harinya sesuai target produksi yang telah ditentukan.' },
        { id: 3, name: 'Video Production', description: 'Memproduksi dan merekam video sebagai bahan konten untuk kebutuhan operasional ternak TikTok.' },
      ], { onConflict: 'id' });
    }

    if (!hasUsers) {
      const adminPassword = bcrypt.hashSync('admin123', 10);
      await supabase.from('users').upsert({
        employee_id: 'ADM001',
        name: 'Administrator',
        email: 'admin@company.com',
        password_hash: adminPassword,
        role: 'admin',
        department_id: null,
        position: 'Owner / Management ENHA',
        phone: '081234567890',
        is_active: 1,
      }, { onConflict: 'email' });
    }

    seededInProcess = true;
  } catch (err) {
    console.warn('Seed check note:', err.message);
  }
}

if (require.main === module) {
  seed().then(() => process.exit(0)).catch(() => process.exit(1));
}

module.exports = { seed };
