export const referenceId = value => String(value?._id || value || '');
const number = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;

// Calculate from the displayed subjects, never from stale document-level totals.
export function buildResultReport(exam, entry) {
  const marks = entry.subjectMarks || entry.marks?.subjectMarks || [];
  const configs = [...(exam.subjects || [])];
  for (const mark of marks) {
    if (!configs.some(config => referenceId(config.subject) === referenceId(mark.subject))) configs.push(mark);
  }
  const absent = entry.isPresent === false || entry.attendance === 'absent' || entry.attendance?.status === 'absent';
  const rows = configs.map(config => {
    const mark = marks.find(item => referenceId(item.subject) === referenceId(config.subject));
    const isAbsent = absent || mark?.isPresent === false;
    const divisions = mark?.useDivisions ? mark.divisionMarks || [] : [];
    const expectedDivisions = config.useDivisions ? config.divisions || [] : [];
    const divisionComplete = divisions.length > 0 && divisions.every(item => number(item.marksObtained) !== null) &&
      (!expectedDivisions.length || expectedDivisions.every(item => divisions.some(div => div.divisionName === item.name)));
    const obtained = isAbsent ? 0 : mark?.useDivisions
      ? (divisionComplete ? divisions.reduce((sum, div) => sum + Number(div.marksObtained), 0) : null)
      : number(mark?.marksObtained ?? mark?.obtainedMarks);
    const maximum = number(mark?.maxMarks ?? config.maxMarks);
    const passMarks = number(mark?.passingMarks ?? config.passingMarks);
    const valid = maximum > 0 && obtained !== null && obtained >= 0 && obtained <= maximum;
    const status = isAbsent ? 'Absent' : !valid ? 'Pending' : passMarks === null ? 'Recorded' : obtained >= passMarks ? 'Pass' : 'Fail';
    const mode = config.reportMarkType || 'total';
    return {
      id: referenceId(config.subject),
      name: config.subject?.name || mark?.subject?.name || mark?.subjectName || config.subjectName || 'Subject',
      obtained: valid ? obtained : null, maximum, passMarks, status,
      included: config.includeInResultTotal !== false,
      oral: mode === 'oral' && valid && !isAbsent ? obtained : null,
      written: mode === 'written' && valid && !isAbsent ? obtained : null,
      remarks: mark?.teacherRemarks || '',
      divisions
    };
  });
  const included = rows.filter(row => row.included);
  const complete = included.length > 0 && included.every(row => row.obtained !== null && row.maximum > 0);
  const total = included.reduce((sum, row) => sum + (row.obtained ?? 0), 0);
  const maximum = included.reduce((sum, row) => sum + (row.maximum ?? 0), 0);
  const percentage = complete && maximum > 0 ? total / maximum * 100 : null;
  const status = absent ? 'Absent' : !complete ? 'Pending' : included.some(row => ['Fail', 'Absent'].includes(row.status))
    ? 'Fail' : included.some(row => row.status === 'Recorded') ? 'Recorded' : 'Pass';
  const grade = percentage === null ? '' : [[90, 'A+'], [80, 'A'], [70, 'B+'], [60, 'B'], [50, 'C+'], [40, 'C'], [30, 'D'], [0, 'F']].find(([minimum]) => percentage >= minimum)?.[1];
  return { rows, total, maximum, percentage, status, complete, grade,
    published: isResultPublished(exam, entry) };
}

export const isResultPublished = (exam, entry) =>
  entry.isPublished === true || entry.result?.isPublished === true || entry.status === 'published' || exam.resultsPublished === true;

export const resultPublicationDate = (exam, entry) =>
  entry.publishedAt || entry.result?.publishedAt || exam.resultsPublishedAt || exam.workflow?.resultsPublishedAt || null;

export function buildReportExamQuery({ academicYear, term, examType, examId } = {}) {
  const clauses = [];
  if (academicYear) clauses.push({ $or: [{ academicYear }, { 'academicInfo.academicYear': academicYear }] });
  if (term) clauses.push({ $or: [{ semester: term }, { 'academicInfo.term': term }] });
  if (examType) clauses.push({ examType });
  if (examId) clauses.push(/^[a-f\d]{24}$/i.test(examId) ? { _id: examId } : { examId });
  return { isDeleted: { $ne: true }, ...(clauses.length ? { $and: clauses } : {}) };
}
