import mongoose from 'mongoose';
import Student from '../models/Student.js';

export const toArray = (value) => {
  if (!value) return [];
  if (Array.isArray(value)) return value.filter(Boolean);
  return [value].filter(Boolean);
};

export const buildExamStudentQuery = ({
  selectionType,
  department,
  targetDepartment,
  departments,
  targetDepartments,
  subDepartments,
  targetSubDepartments,
  batches,
  targetBatches,
  targetStandards,
  targetDepartmentStandard,
  customStudents,
  search
}) => {
  const query = {
    isActive: true,
    status: 'active'
  };

  const departmentId = targetDepartment || department;
  const departmentIds = toArray(targetDepartments || departments).filter(id => id !== '__all__');
  const subDepartmentIds = toArray(targetSubDepartments || subDepartments);
  const batchIds = toArray(targetBatches || batches);
  const standards = toArray(targetStandards);

  if (selectionType === 'department') {
    if (departmentIds.length > 0) {
      query.department = { $in: departmentIds };
    } else if (departmentId) {
      query.department = departmentId;
    }
  }

  if (selectionType === 'departmentStandard') {
    if (departmentId) query.department = departmentId;
    if (targetDepartmentStandard) query.currentStandard = targetDepartmentStandard;
  }

  if (selectionType === 'subDepartment' && subDepartmentIds.length > 0) {
    if (departmentId) query.department = departmentId;
    query.subDepartments = { $in: subDepartmentIds };
  }

  if (selectionType === 'batch' && batchIds.length > 0) {
    if (departmentId) query.department = departmentId;
    query.batches = { $in: batchIds };
  }

  if (selectionType === 'standard' && standards.length > 0) {
    query.currentStandard = { $in: standards };
  }

  if (selectionType === 'custom') {
    query._id = { $in: toArray(customStudents) };
  }

  if (search) {
    const searchRegex = new RegExp(search, 'i');
    query.$and = query.$and || [];
    query.$and.push({
      $or: [
        { fullName: searchRegex },
        { admissionNo: searchRegex },
        { studentId: searchRegex }
      ]
    });
  }

  return query;
};

const isId = value => typeof value === 'string' && mongoose.isObjectIdOrHexString(value);
const isStandard = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 64;
const isList = (value, validate) => Array.isArray(value) && value.length > 0 && value.every(validate);

export function normalizeAudienceRule(rule) {
  const { selectionType, targetDepartment, targetSubDepartments, targetBatches, targetStandards, targetDepartmentStandard } = rule || {};
  if (selectionType === 'standard' && isList(targetStandards, isStandard)) return { selectionType, targetStandards };
  if (!isId(targetDepartment)) return null;
  if (selectionType === 'department') return { selectionType, targetDepartment };
  if (selectionType === 'departmentStandard' && isStandard(targetDepartmentStandard)) return { selectionType, targetDepartment, targetDepartmentStandard };
  if (selectionType === 'subDepartment' && isList(targetSubDepartments, isId)) return { selectionType, targetDepartment, targetSubDepartments };
  if (selectionType === 'batch' && isList(targetBatches, isId)) return { selectionType, targetDepartment, targetBatches };
  return null;
}

export const getStudentSelectFields = 'admissionNo fullName currentStandard department subDepartments batches status';

const getUniqueStudentIdsFromCriteria = async (criteria = []) => {
  const rules = toArray(criteria).filter(rule => rule && typeof rule === 'object');
  if (rules.length === 0) return [];

  const idSet = new Set();
  for (const rule of rules) {
    const query = buildExamStudentQuery(rule);
    const students = await Student.find(query).select('_id').lean();
    students.forEach(student => idSet.add(student._id.toString()));
  }

  return Array.from(idSet);
};

export const resolveCustomStudentIds = async ({ customStudents, audienceCriteria }) => {
  const manualIds = toArray(customStudents).map(student => student?._id || student).filter(Boolean);
  const criteriaIds = await getUniqueStudentIdsFromCriteria(audienceCriteria);
  return Array.from(new Set([...manualIds.map(String), ...criteriaIds.map(String)]));
};
