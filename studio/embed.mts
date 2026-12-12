// Keep the signed application script unchanged. Insert only inert JSON into the report.
export const placeholder = '<script id="snapshot" type="application/json">null</script>';

export function embedAnalysis(template: string, analysis: object): string {
  if (template.split(placeholder).length !== 2) throw new Error('Expected one empty Studio snapshot');
  const safe = JSON.stringify(analysis).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026');
  return template.replace(placeholder, () => placeholder.replace('null', () => safe));
}
