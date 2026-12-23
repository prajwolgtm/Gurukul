export function parseVisitDetails(body) {
  const { meetingTargets, visitReason, preferredDate, preferredEndDate, visitors, numberOfVisitors, wantsShortOuting, vehicleDetails } = body;
  if (!Array.isArray(meetingTargets) || !meetingTargets.length || meetingTargets.some(v => !['veda_office', 'student', 'class_teacher', 'principal_office'].includes(v))) throw Error('Choose whom to meet');
  if (!['regular', 'medical_emergency', 'academic_discussion', 'other'].includes(visitReason)) throw Error('Choose visit reason');
  const valid = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
  if (!valid(preferredDate) || !valid(preferredEndDate) || preferredEndDate < preferredDate) throw Error('Choose a valid date range');
  if (!Number.isInteger(numberOfVisitors) || numberOfVisitors < 1 || numberOfVisitors > 5 ||
      !Array.isArray(visitors) || visitors.length !== numberOfVisitors || visitors.some(v => typeof v.name !== 'string' || !v.name.trim() || v.name.length > 150)) throw Error('Enter every visitor name (1 to 5)');
  const purpose = visitReason === 'other' ? body.purpose?.trim() : ({ regular: 'Regular Visit', medical_emergency: 'Medical Emergency', academic_discussion: 'Academic Discussion' })[visitReason];
  if (!purpose || purpose.length > 500) throw Error('Enter the other reason');
  return { meetingTargets: [...new Set(meetingTargets)], visitReason, preferredEndDate: new Date(preferredEndDate), purpose, numberOfVisitors,
    visitors: visitors.map(v => ({ name: v.name.trim(), relationship: 'guardian' })),
    wantsShortOuting: wantsShortOuting === true, vehicleDetails: String(vehicleDetails || '').trim().slice(0,200) };
}
