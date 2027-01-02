import express from 'express';
import mongoose from 'mongoose';
import CalendarEvent from '../models/CalendarEvent.js';
import Student from '../models/Student.js';
import Teacher from '../models/Teacher.js';
import Task from '../models/Task.js';
import User from '../models/User.js';
import { auth } from '../middleware/auth.js';
import { permit } from '../middleware/rbac.js';
import { FULL_ACCESS_ROLES, ROLES } from '../utils/roles.js';
import { teacherStudentIds } from '../utils/teacherStudentScope.js';
import { bengaluruPanchang, bengaluruTithis, calendarMonth, dateInIndia, isCalendarDate } from '../utils/calendarDates.js';

const router = express.Router();
const canManage = permit(...FULL_ACCESS_ROLES);
router.use(auth, permit(...FULL_ACCESS_ROLES, ROLES.HOD, ROLES.TEACHER, ROLES.OFFICE_STAFF, ROLES.CARETAKER));

const handler = callback => (req, res, next) => Promise.resolve(callback(req, res)).catch(next);
const invalid = (res, message) => res.status(400).json({ message });
const eventFields = 'date kind title details noClasses originalDate paksha';
const teachingAccounts = { role: ROLES.TEACHER, isActive: true };

function eventInput(body) {
  const { date, kind, title, details = '', noClasses = false } = body || {};
  if (!isCalendarDate(date) || !['tithi', 'nakshatra', 'holiday', 'event'].includes(kind) ||
      typeof title !== 'string' || !title.trim() || title.trim().length > 120 ||
      typeof details !== 'string' || details.length > 1000 || typeof noClasses !== 'boolean') return null;
  return { date, kind, title: title.trim(), details: details.trim(), noClasses };
}

function calendarEvent(event) {
  const { _id, date, kind, title, details, noClasses, originalDate, paksha } = event;
  return { _id, date, kind, title, details, noClasses, originalDate, paksha };
}

async function monthEvents({ first, next }) {
  const range = { $gte: first, $lt: next };
  const records = await CalendarEvent.find({
    $or: [{ date: range, deleted: false }, { originalDate: range }]
  }).select(eventFields + ' deleted').lean();
  const entries = records.filter(event => !event.deleted && event.date >= first && event.date < next);
  const storedTithiDates = new Set(records.flatMap(event => [
    event.originalDate, event.kind === 'tithi' && !event.deleted ? event.date : null
  ]));
  const storedNakshatraDates = new Set(entries.filter(event => event.kind === 'nakshatra').map(event => event.date));
  const calculated = [];
  for (const { date, title, paksha, noClasses, nakshatra } of bengaluruPanchang(first, next)) {
    if (!storedTithiDates.has(date)) calculated.push({ _id: date, date, title, paksha, noClasses, kind: 'tithi', calculated: true });
    if (!storedNakshatraDates.has(date)) calculated.push({ _id: date, date, title: nakshatra, kind: 'nakshatra', calculated: true });
  }
  return [...entries.map(calendarEvent), ...calculated];
}

const isAmavasya = entry => entry.kind === 'tithi' && /^(amavasya|amavasai|अमावस्या|ಅಮಾವಾಸ್ಯೆ)$/iu.test(entry.title.trim());

router.get('/planning', handler(async (req, res) => {
  const bounds = calendarMonth(req.query.month);
  if (!bounds) return invalid(res, 'Choose a valid month.');
  const entries = await monthEvents(bounds);
  res.json({ amavasyaDates: [...new Set(entries.filter(isAmavasya).map(entry => entry.date))].sort() });
}));

function birthdays(profiles, month, next, personType) {
  return profiles.flatMap(profile => {
    const birthday = dateInIndia(profile.dateOfBirth);
    const date = month.slice(0, 4) + birthday.slice(4);
    const title = personType === 'student' ? profile.fullName : profile.user?.fullName;
    if (!title || date < month || date >= next || !isCalendarDate(date)) return [];
    return [{ _id: profile._id, date, title, kind: 'birthday', personType }];
  });
}

router.get('/', handler(async (req, res) => {
  const bounds = calendarMonth(req.query.month);
  if (!bounds) return invalid(res, 'Choose a valid month.');
  const { first, next } = bounds;
  const manager = FULL_ACCESS_ROLES.has(req.user.role);
  const teaching = req.user.role === ROLES.TEACHER;
  const studentFilter = { isActive: true, status: 'active', dateOfBirth: { $type: 'date' } };
  if (teaching) studentFilter._id = { $in: await teacherStudentIds(req.user.id) };
  const taskFilter = { due_date: { $gte: new Date(first + 'T00:00:00+05:30'), $lt: new Date(next + 'T00:00:00+05:30') } };
  if (teaching) taskFilter.assigned_to = req.user.id;

  const [events, students, teachers, tasks] = await Promise.all([
    monthEvents(bounds),
    manager || teaching || req.user.role === ROLES.OFFICE_STAFF
      ? Student.find(studentFilter).select('fullName dateOfBirth').lean() : [],
    manager || teaching || req.user.role === ROLES.OFFICE_STAFF
      ? Teacher.find({ status: { $in: ['active', 'on_leave'] }, dateOfBirth: { $type: 'date' } })
        .select('user dateOfBirth').populate({ path: 'user', match: teachingAccounts, select: 'fullName' }).lean() : [],
    manager || teaching
      ? Task.find(taskFilter).select('title description due_date assigned_to status').populate('assigned_to', 'fullName').lean() : []
  ]);
  res.json({
    entries: [
      ...events,
      ...birthdays(students, first, next, 'student'),
      ...birthdays(teachers, first, next, 'teacher'),
      ...tasks.map(task => ({
        _id: task._id, date: dateInIndia(task.due_date), kind: 'task', title: task.title,
        details: task.description, assignee: task.assigned_to?.fullName, status: task.status
      }))
    ]
  });
}));

router.get('/teachers', canManage, handler(async (_req, res) => {
  res.json({ teachers: await User.find(teachingAccounts).select('fullName').sort('fullName').lean() });
}));

router.post('/events', canManage, handler(async (req, res) => {
  const event = eventInput(req.body);
  if (!event) return invalid(res, 'Enter a valid date, event type, and title.');
  const record = await CalendarEvent.create({ ...event, updatedBy: req.user.id });
  res.status(201).json(calendarEvent(record));
}));

router.put('/events/:id', canManage, handler(async (req, res) => {
  const event = eventInput(req.body);
  if (!event || !mongoose.isObjectIdOrHexString(req.params.id)) return invalid(res, 'Enter a valid calendar entry.');
  const current = await CalendarEvent.findOne({ _id: req.params.id, deleted: false });
  if (!current) return res.status(404).json({ message: 'Calendar entry not found.' });
  if (current.title !== event.title || event.kind !== 'tithi') current.paksha = undefined;
  current.set({ ...event, updatedBy: req.user.id });
  await current.save();
  res.json(calendarEvent(current));
}));

router.delete('/events/:id', canManage, handler(async (req, res) => {
  if (!mongoose.isObjectIdOrHexString(req.params.id)) return invalid(res, 'Enter a valid calendar entry.');
  const result = await CalendarEvent.updateOne({ _id: req.params.id, deleted: false }, {
    deleted: true, updatedBy: req.user.id
  });
  if (!result.matchedCount) return res.status(404).json({ message: 'Calendar entry not found.' });
  res.sendStatus(204);
}));

router.post('/tasks', canManage, handler(async (req, res) => {
  const { date, assignedTo, title, details } = req.body || {};
  if (!isCalendarDate(date) || !mongoose.isObjectIdOrHexString(assignedTo) ||
      typeof title !== 'string' || !title.trim() || title.trim().length > 120 ||
      typeof details !== 'string' || !details.trim() || details.length > 1000) {
    return invalid(res, 'Choose a teacher and enter a task title and description.');
  }
  if (!await User.exists({ ...teachingAccounts, _id: assignedTo })) {
    return invalid(res, 'Choose an active teacher account.');
  }
  const task = await Task.create({
    title, description: details, due_date: new Date(date + 'T23:59:59+05:30'),
    created_by: req.user.id, assigned_to: assignedTo
  });
  res.status(201).json({ _id: task._id });
}));

router.post('/panchang/:year', canManage, handler(async (req, res) => {
  const year = Number(req.params.year);
  if (!/^20\d{2}$/.test(req.params.year)) return invalid(res, 'Choose a year between 2000 and 2099.');
  const now = new Date();
  const operations = bengaluruTithis(year).map(entry => ({
    updateOne: {
      filter: { originalDate: entry.date },
      update: { $setOnInsert: {
        ...entry, originalDate: entry.date, kind: 'tithi', deleted: false,
        updatedBy: req.user.id, createdAt: now, updatedAt: now
      } },
      upsert: true,
      timestamps: false
    }
  }));
  const result = await CalendarEvent.bulkWrite(operations, { ordered: false });
  res.json({ added: result.upsertedCount });
}));

export default router;
