export function splitIndentedChapterParagraph(html: string): string {
  const wrapper = /^\s*<p>([^<>]*)<\/p>\s*$/i.exec(html)
  if (!wrapper) return html

  // Some source rules wrap CRLF-separated, two-space-indented text in one paragraph.
  const lines = wrapper[1].split('\r\n').filter(line => line.trim())
  if (lines.length < 2 || !lines.slice(1).every(line => /^ {2}\S/.test(line))) return html

  return lines.map(line => '<p>' + line + '</p>').join('')
}
