import Batch from '../models/Batch.js';
import { buildExamStudentQuery } from './studentAudience.js';
import { referenceId } from './resultReport.js';
import { ROLES } from './roles.js';

export const canViewExamRemarks = role =>
  [ROLES.ADMIN, ROLES.COORDINATOR, ROLES.PRINCIPAL, ROLES.HOD, ROLES.TEACHER].includes(role);

export const hasWholeExamView = (exam, userId) =>
  Boolean(exam.invigilators?.some(teacher => referenceId(teacher) === String(userId)));

export const canEnterSubjectMarks = (subject, userId) => subject.teacherAccess?.some(link =>
  referenceId(link.teacher) === String(userId) && link.permission === 'edit'
);

export async function examMarksAudience(exam) {
  const query = buildExamStudentQuery(exam);
  const missingTarget = (exam.selectionType === 'subDepartment' && !query.subDepartments)
    || (exam.selectionType === 'batch' && !query.batches)
    || (exam.selectionType === 'standard' && !query.currentStandard)
    || (exam.selectionType === 'departmentStandard' && (!query.department || !query.currentStandard));
  if (missingTarget) return { ...query, _id: { $in: [] } };
  if (exam.academicYear && exam.targetBatches?.length) {
    const matchingBatches = await Batch.distinct('_id', {
      _id: { $in: exam.targetBatches.map(referenceId) },
      academicYear: exam.academicYear
    });
    query.batches = { $in: matchingBatches };
  }
  return query;
}

export const buildExamSubjectsWithTeachers = async (subjectConfigs) => {
  return Promise.all(subjectConfigs.map(async config => {
    const source = typeof config === 'string' ? {} : config;
    const subjectId = typeof config === 'string' ? config : config.subject || config._id;
    const requestedAccess = Array.isArray(source.teacherAccess) ? source.teacherAccess : [];
    const accessByTeacher = new Map();
    requestedAccess.forEach(link => {
      const teacher = link?.teacher?._id || link?.teacher;
      if (teacher) accessByTeacher.set(teacher.toString(), link.permission === 'view' ? 'view' : 'edit');
    });

    const result = {
      subject: subjectId,
      maxMarks: source.maxMarks || 100,
      passingMarks: source.passingMarks ?? 40,
      includeInResultTotal: source.includeInResultTotal !== false,
      reportMarkType: ['oral', 'written'].includes(source.reportMarkType) ? source.reportMarkType : 'total',
      weightage: source.weightage || 1,
      useDivisions: Boolean(source.useDivisions),
      divisions: [] ,
      teacherAccess: [...accessByTeacher].map(([teacher, permission]) => ({ teacher, permission }))
    };

    if (result.useDivisions) {
      result.divisions = Array.from({ length: 10 }, (_, index) => ({
        name: `Division ${index + 1}`,
        maxMarks: 10,
        order: index + 1
      }));
    }
    return result;
  }));
};
