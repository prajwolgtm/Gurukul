const messages = {
  "New leave request": ["नया अवकाश अनुरोध","ಹೊಸ ರಜೆ ವಿನಂತಿ"],
  "New visit request": ["मुलाक़ात का नया अनुरोध","ಹೊಸ ಭೇಟಿ ವಿನಂತಿ"],
  "Leave request approved": ["अवकाश अनुरोध स्वीकृत","ರಜೆ ವಿನಂತಿ ಅನುಮೋದಿಸಲಾಗಿದೆ"],
  "Leave request rejected": ["अवकाश अनुरोध अस्वीकृत","ರಜೆ ವಿನಂತಿ ತಿರಸ್ಕರಿಸಲಾಗಿದೆ"],
  "Leave request rescheduled": ["अवकाश की तारीख बदली गई","ರಜೆಯ ದಿನಾಂಕ ಬದಲಾಗಿದೆ"],
  "Leave request cancelled": ["अवकाश अनुरोध रद्द","ರಜೆ ವಿನಂತಿ ರದ್ದಾಗಿದೆ"],
  "Visit request approved": ["मुलाक़ात का अनुरोध स्वीकृत","ಭೇಟಿ ವಿನಂತಿ ಅನುಮೋದಿಸಲಾಗಿದೆ"],
  "Visit request rejected": ["मुलाक़ात का अनुरोध अस्वीकृत","ಭೇಟಿ ವಿನಂತಿ ತಿರಸ್ಕರಿಸಲಾಗಿದೆ"],
  "Visit request rescheduled": ["मुलाक़ात का समय बदला गया","ಭೇಟಿಯ ಸಮಯ ಮರುನಿಗದಿಯಾಗಿದೆ"],
  "Visit request cancelled": ["मुलाक़ात का अनुरोध रद्द","ಭೇಟಿ ವಿನಂತಿ ರದ್ದಾಗಿದೆ"],
  "New student note": ["विद्यार्थी पर नया नोट","ವಿದ್ಯಾರ್ಥಿಯ ಕುರಿತು ಹೊಸ ಟಿಪ್ಪಣಿ"],
  "Student note updated": ["विद्यार्थी का नोट अपडेट हुआ","ವಿದ್ಯಾರ್ಥಿಯ ಟಿಪ್ಪಣಿ ನವೀಕರಿಸಲಾಗಿದೆ"],
  "Parent entered for leave pickup": ["अवकाश के लिए विद्यार्थी को लेने अभिभावक आए","ವಿದ್ಯಾರ್ಥಿಯನ್ನು ರಜೆಗೆ ಕರೆದೊಯ್ಯಲು ಪೋಷಕರು ಬಂದರು"],
  "Parent entered for visit": ["अभिभावक मुलाक़ात के लिए आए","ಪೋಷಕರು ಭೇಟಿಗೆ ಬಂದರು"],
  "Parent left after visit": ["अभिभावक मुलाक़ात के बाद चले गए","ಭೇಟಿಯ ನಂತರ ಪೋಷಕರು ಹೊರಟರು"],
  "Parent and student left the gate": ["अभिभावक और विद्यार्थी गेट से बाहर गए","ಪೋಷಕರು ಮತ್ತು ವಿದ್ಯಾರ್ಥಿ ದ್ವಾರದಿಂದ ಹೊರಹೋದರು"],
  "Student returned from leave": ["विद्यार्थी अवकाश से लौटा","ವಿದ್ಯಾರ್ಥಿ ರಜೆಯಿಂದ ಹಿಂದಿರುಗಿದರು"],
  "Student returned from visit outing": ["विद्यार्थी मुलाक़ात के दौरान बाहर जाकर लौटा","ಭೇಟಿಯ ವೇಳೆ ಹೊರಗೆ ಹೋಗಿದ್ದ ವಿದ್ಯಾರ್ಥಿ ಹಿಂದಿರುಗಿದರು"],
  "Student returned late": ["विद्यार्थी देर से लौटा","ವಿದ್ಯಾರ್ಥಿ ತಡವಾಗಿ ಹಿಂದಿರುಗಿದರು"],
  "Red alert: Student returned late": ["लाल चेतावनी: विद्यार्थी देर से लौटा","ಕೆಂಪು ಎಚ್ಚರಿಕೆ: ವಿದ್ಯಾರ್ಥಿ ತಡವಾಗಿ ಹಿಂದಿರುಗಿದರು"],
  "Red alert: Return QR expired": ["लाल चेतावनी: वापसी QR की अवधि समाप्त","ಕೆಂಪು ಎಚ್ಚರಿಕೆ: ಹಿಂದಿರುಗುವ QR ಅವಧಿ ಮುಗಿದಿದೆ"],
  "Student: {name}": ["विद्यार्थी: {name}","ವಿದ್ಯಾರ್ಥಿ: {name}"],
  "Over 30 min late · Office approval required": ["30 मिनट से अधिक देर · कार्यालय की अनुमति आवश्यक","30 ನಿಮಿಷಕ್ಕಿಂತ ಹೆಚ್ಚು ತಡ · ಕಚೇರಿಯ ಅನುಮೋದನೆ ಅಗತ್ಯ"],
  "{count} min late": ["{count} मिनट की देरी","{count} ನಿಮಿಷ ತಡ"],
  "Open Gurukul to view details.": ["विवरण देखने के लिए गुरुकुल खोलें।","ವಿವರಗಳನ್ನು ನೋಡಲು ಗುರುಕುಲ ತೆರೆಯಿರಿ."],
  "Sri Sri Gurukul": ["श्री श्री गुरुकुल","ಶ್ರೀ ಶ್ರೀ ಗುರುಕುಲ"],
  "This is a test notification from Gurukul.": ["यह गुरुकुल की परीक्षण सूचना है।","ಇದು ಗುರುಕುಲದ ಪರೀಕ್ಷಾ ಅಧಿಸೂಚನೆ."]
};

export function pushText(language, text, values = {}) {
  const index = language === "hi" ? 0 : language === "kn" ? 1 : -1;
  const label = (Object.hasOwn(messages, text) && messages[text][index]) || text;
  return label.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? "");
}

export function formatPushPreview(details, language) {
  const { id, title, studentName, action, lateMinutes } = details;
  const body = studentName ? [pushText(language, 'Student: {name}', { name: studentName })]
    : [pushText(language, 'Open Gurukul to view details.')];
  if (action === 'gate_return_blocked') {
    body.push(pushText(language, 'Over 30 min late · Office approval required'));
  } else if (lateMinutes && ['gate_returned_late', 'gate_returned_overdue'].includes(action)) {
    body.push(pushText(language, '{count} min late', { count: lateMinutes }));
  }
  return { id, title: pushText(language, title), body: body.join(' · ') };
}
