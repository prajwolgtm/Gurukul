import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

export async function sendReportPdf(res, filename, generate, disposition = 'attachment') {
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gurukul-result-'));
  const outputPath = path.join(folder, filename);
  try {
    await generate(outputPath);
    res.set('Cache-Control', 'private, no-store');
    res.set('Content-Disposition', `${disposition}; filename="${filename}"`);
    res.sendFile(outputPath, error => {
      fs.promises.rm(folder, { recursive: true, force: true }).catch(console.error);
      if (error && !res.headersSent) res.status(500).json({ success: false, message: 'Unable to download report' });
    });
  } catch (error) {
    await fs.promises.rm(folder, { recursive: true, force: true });
    throw error;
  }
}
