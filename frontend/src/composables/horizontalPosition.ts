// Offsets count decoded body text only, in the same UTF-16 units as paragraph slicing.
export function createHorizontalPosition() {
  let starts: number[] = []
  let anchor: number | null = null

  function reflow(pages: string[]) {
    const template = document.createElement('template')
    let offset = 0
    starts = pages.map(html => {
      const start = offset
      template.innerHTML = html
      for (const p of template.content.querySelectorAll('p')) {
        offset += p.textContent?.length ?? 0
      }
      return start
    })

    // Keep the user's anchor across intermediate layouts. Recording the newly
    // aligned page start here would move the reader backwards on each resize.
    if (anchor === null) return 0
    let index = 0
    while (index + 1 < starts.length && starts[index + 1] <= anchor) index++
    return index
  }

  function select(index: number) {
    anchor = index === 0 ? null : starts[index] ?? null
  }

  function reset() {
    starts = []
    anchor = null
  }

  return { reflow, select, reset }
}
