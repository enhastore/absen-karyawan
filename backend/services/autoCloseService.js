const { supabase } = require('../config/database');
const { getWIBDate } = require('../config/timezone');

let lastCheckedDate = null;
let lastCheckedAt = 0;

/**
 * Calculate hours worked between HH:MM strings, handling midnight rollover.
 */
function calcWorkHours(clockIn, clockOut) {
  if (!clockIn || !clockOut) return 0;
  const [inH, inM] = clockIn.split(':').map(Number);
  const [outH, outM] = clockOut.split(':').map(Number);
  let diffMinutes = (outH * 60 + outM) - (inH * 60 + inM);
  if (diffMinutes < 0) diffMinutes += 24 * 60;
  return Math.max(0, Math.round((diffMinutes / 60) * 100) / 100);
}

/**
 * Automatically close any attendance rows from previous days (date < todayWIB)
 * that still have clock_in set and clock_out IS NULL.
 * Ensures at 00:00 WIB every employee can cleanly clock in for the new day,
 * while preserving accounts_created and daily_earnings as payroll source of truth.
 */
async function autoCloseUnfinishedShifts(todayStr = getWIBDate(), { force = false } = {}) {
  if (!supabase) return { closedCount: 0 };

  const now = Date.now();
  if (!force && lastCheckedDate === todayStr && (now - lastCheckedAt) < 30000) {
    return { closedCount: 0, cached: true };
  }

  try {
    const { data: openRows, error } = await supabase
      .from('attendance')
      .select('id, user_id, date, clock_in, accounts_created, rate_per_account, daily_earnings, work_report')
      .lt('date', todayStr)
      .not('clock_in', 'is', null)
      .is('clock_out', null);

    if (error) {
      console.warn('autoCloseUnfinishedShifts query note:', error.message);
      return { closedCount: 0, error: error.message };
    }

    lastCheckedDate = todayStr;
    lastCheckedAt = now;

    if (!openRows || openRows.length === 0) {
      return { closedCount: 0 };
    }

    let closedCount = 0;
    for (const row of openRows) {
      const workHours = calcWorkHours(row.clock_in, '00:00');
      const acc = row.accounts_created || 0;
      const rate = row.rate_per_account || 500;
      const earnings = (row.daily_earnings !== undefined && row.daily_earnings !== null && row.daily_earnings > 0)
        ? row.daily_earnings
        : (acc * rate);
      const report = (row.work_report && String(row.work_report).trim() !== '')
        ? row.work_report
        : 'Selesai otomatis pukul 00:00 WIB (ganti hari)';

      const { error: updErr } = await supabase
        .from('attendance')
        .update({
          clock_out: '00:00',
          work_hours: workHours,
          overtime_hours: 0,
          daily_earnings: earnings,
          work_report: report,
        })
        .eq('id', row.id);

      if (!updErr) closedCount++;
    }

    if (closedCount > 0) {
      console.log(`🕛 Auto-closed ${closedCount} unfinished attendance shift(s) prior to ${todayStr} (00:00 WIB reset).`);
    }

    return { closedCount };
  } catch (err) {
    console.warn('autoCloseUnfinishedShifts error:', err.message);
    return { closedCount: 0, error: err.message };
  }
}

module.exports = { autoCloseUnfinishedShifts, calcWorkHours };
