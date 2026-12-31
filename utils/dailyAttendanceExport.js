import XLSX from 'xlsx';
import AttendanceSession from '../models/AttendanceSession.js';
import DailyAttendance from '../models/DailyAttendance.js';
import Student from '../models/Student.js';
import { attendanceDay } from './todayAttendance.js';

const dayFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
const admissionOrder = new Intl.Collator('en-IN', { numeric: true, sensitivity: 'base' });
const validDay = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)
  && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;

export function attendanceExportPeriod(startDate, endDate) {
  if (!validDay(startDate) || !validDay(endDate) || startDate > endDate) return null;
  return { startDate, endDate, start: attendanceDay(startDate).start, end: attendanceDay(endDate).end };
}

const codes = { Present: 'P', Absent: 'A', Sick: 'S', Leave: 'L' };
export const attendanceLegend = 'P Present  |  A Absent  |  S Sick  |  L Leave  |  - Unrecorded';
export const sessionCode = (record, key) => codes[record.sessions?.[key]?.status] || '-';

export function reportTotals(record, sessions) {
  const counts = { P: 0, A: 0, S: 0, L: 0 };
  for (const session of sessions) {
    const code = sessionCode(record, session.key);
    if (code !== '-') counts[code]++;
  }
  const total = counts.P + counts.A + counts.S + counts.L;
  return {
    ...counts, percentage: total ? counts.P / total : null,
    status: total ? record.overallStatus || '-' : '-'
  };
}

function compareStudents(a, b) {
  const [numberA = '', yearA] = (a.student?.admissionNo || '').split('/');
  const [numberB = '', yearB] = (b.student?.admissionNo || '').split('/');
  return Number(!numberA) - Number(!numberB) || (Number(yearA) || 0) - (Number(yearB) || 0) ||
    admissionOrder.compare(numberA, numberB) || admissionOrder.compare(a.student?.fullName || '', b.student?.fullName || '');
}

export async function loadAttendanceExport(period, includeActiveRoster) {
  const { startDate, endDate, start, end } = period;
  const fields = 'fullName admissionNo department subDepartments';
  const academicRefs = [{ path: 'department', select: 'name' }, { path: 'subDepartments', select: 'name' }];
  const [configured, records, activeStudents] = await Promise.all([
    AttendanceSession.getInOrder().select('sessionKey displayNames').lean(),
    DailyAttendance.find({ attendanceDate: { $gte: start, $lt: end }, isActive: { $ne: false } })
      .select('student attendanceDate sessions overallStatus')
      .sort({ attendanceDate: 1, _id: 1 })
      .populate({ path: 'student', select: fields, populate: academicRefs }).lean(),
    includeActiveRoster
      ? Student.find({ isActive: true, status: 'active' }).select(fields).populate(academicRefs).lean() : []
  ]);

  const byDate = new Map();
  const sessionNames = new Map(configured.map(session => [session.sessionKey, session.displayNames?.english || session.sessionKey]));
  const parsedRows = records.filter(record => record.student);
  for (const record of parsedRows) {
    const parts = Object.fromEntries(dayFormatter.formatToParts(record.attendanceDate).map(({ type, value }) => [type, value]));
    const date = `${parts.year}-${parts.month}-${parts.day}`;
    // Preserve recorded sessions even if their configuration was removed.
    for (const key of Object.keys(record.sessions || {})) {
      if (!sessionNames.has(key)) sessionNames.set(key, key.replaceAll('_', ' '));
    }
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push(record);
  }

  if (includeActiveRoster) {
    const rows = byDate.get(startDate) || [];
    const savedStudents = new Set(rows.map(row => String(row.student._id)));
    for (const student of activeStudents) {
      if (!savedStudents.has(String(student._id))) rows.push({ student, sessions: {} });
    }
    byDate.set(startDate, rows);
  }

  return {
    startDate, endDate,
    sessions: [...sessionNames].map(([key, name]) => ({ key, name })),
    days: [...byDate].map(([date, rows]) => ({ date, rows: rows.sort(compareStudents) }))
  };
}

export function buildAttendanceWorkbook({ startDate, endDate, sessions, days }) {
  const title = startDate === endDate ? startDate : `${startDate} to ${endDate}`;
  const workbook = XLSX.utils.book_new();
  const headers = ['Date', 'S.No', 'Admission No', 'Student Name', 'Veda / Shakha',
    ...sessions.map(session => session.name), 'P', 'A', 'S', 'L', 'Attendance %', 'Overall Status'];
  const rows = [[`Daily Attendance - ${title}`], [attendanceLegend], headers];
  for (const { date, rows: students } of days) {
    students.forEach((record, index) => {
      const { student } = record;
      const totals = reportTotals(record, sessions);
      const academic = [student.department?.name, ...(student.subDepartments || []).map(branch => branch?.name)].filter(Boolean).join(' - ');
      rows.push([date, index + 1, student.admissionNo, student.fullName, academic,
        ...sessions.map(session => sessionCode(record, session.key)),
        totals.P, totals.A, totals.S, totals.L, totals.percentage ?? undefined, totals.status]);
    });
  }
  if (rows.length === 3) rows.push(['No attendance records in this period.']);
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  sheet['!cols'] = [13, 7, 17, 36, 25, ...sessions.map(() => 16), 6, 6, 6, 6, 14, 17].map(wch => ({ wch }));
  const range = XLSX.utils.decode_range(sheet['!ref']);
  if (days.some(day => day.rows.length)) {
    sheet['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 2, c: 0 }, e: range.e }) };
    for (let row = 3; row <= range.e.r; row++) {
      const address = XLSX.utils.encode_cell({ r: row, c: headers.length - 2 });
      if (sheet[address]) sheet[address].z = '0.0%';
    }
  }
  XLSX.utils.book_append_sheet(workbook, sheet, 'Daily Attendance');
  return workbook;
}
