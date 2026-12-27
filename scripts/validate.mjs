export function checkReport(stdout, expectedType) {
  let report
  try {
    report = JSON.parse(stdout)
  } catch {
    throw new Error('plugin validate did not return JSON')
  }
  if (report?.manifest?.type !== expectedType || !Array.isArray(report.contents)) {
    throw new Error(`Invalid ${expectedType} validation report`)
  }

  const warnings = []
  const failures = []
  for (const section of [report.manifest, ...report.contents]) {
    if (!Array.isArray(section?.errors) || !Array.isArray(section.warnings)) {
      throw new Error('Invalid validation diagnostics')
    }
    for (const kind of ['errors', 'warnings']) {
      for (const item of section[kind]) {
        if (typeof item?.message !== 'string') throw new Error('Invalid diagnostic message')
        const line = [section.file, item.path, item.message].filter(Boolean).join(': ')
        // Claude Code 2.1.358 reports type errors as warnings with code: null.
        if (kind === 'errors' || /^error TS\d+:/.test(item.message)) failures.push(line)
        else warnings.push(line)
      }
    }
  }
  if (report.directory != null) {
    const { findings } = report.directory
    if (!Array.isArray(findings)) throw new Error('Invalid directory findings')
    for (const finding of findings) {
      if (typeof finding?.message !== 'string' || typeof finding.severity !== 'string') {
        throw new Error('Invalid directory finding')
      }
      const output = finding.severity === 'error' ? failures : warnings
      output.push(`${finding.file ?? expectedType}: ${finding.message}`)
    }
  }
  if (failures.length) throw new Error(failures.join('\n'))
  if (report.success !== true) throw new Error(`${expectedType} validation failed`)
  return warnings
}
