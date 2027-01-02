import Foundation

/// `candidate` and `current`, both written from `base`, as one text: each side's changed lines in
/// place. Nil when they changed the same lines differently. The host merges a `Markdown` field the
/// same way (spec 1.4, "Merging rows").
public func mergeLines(base: String, candidate: String, current: String) -> String? {
    if candidate == current || current == base { return candidate }
    if candidate == base { return current }
    let base = lines(base)
    let ours = edits(from: base, to: lines(candidate)), theirs = edits(from: base, to: lines(current))
    let all = (ours.map { ($0, true) } + theirs.map { ($0, false) }).sorted { ($0.0.start, $0.0.end) < ($1.0.start, $1.0.end) }
    var result: [String] = [], cursor = 0, index = 0
    while index < all.count {
        var group = [all[index]]
        let start = all[index].0.start
        var end = all[index].0.end
        index += 1
        while index < all.count, all[index].0.start < end || (all[index].0.start == start && end == start && all[index].0.end == start) {
            group.append(all[index])
            end = max(end, all[index].0.end)
            index += 1
        }
        result += base[cursor..<start]
        // What each side makes of the lines the group covers.
        func side(_ isOurs: Bool) -> [String] {
            var made: [String] = [], at = start
            for (edit, mine) in group where mine == isOurs {
                made += base[at..<edit.start] + edit.replacement
                at = edit.end
            }
            return made + base[at..<end]
        }
        let mine = side(true), other = side(false)
        if !group.contains(where: { !$0.1 }) || mine == other { result += mine }
        else if !group.contains(where: \.1) { result += other }
        else { return nil }
        cursor = end
    }
    return (result + base[cursor...]).joined()
}

private struct LineEdit { var start: Int, end: Int, replacement: [String] }

/// Each line with its line break, so that a last line with none differs from one that has it.
private func lines(_ text: String) -> [String] {
    var lines = text.components(separatedBy: "\n")
    let last = lines.removeLast()
    return lines.map { $0 + "\n" } + (last.isEmpty ? [] : [last])
}

private func edits(from base: [String], to changed: [String]) -> [LineEdit] {
    let difference = changed.difference(from: base)
    let removed = Set(difference.removals.map { if case let .remove(offset, _, _) = $0 { offset } else { -1 } })
    let inserted = Set(difference.insertions.map { if case let .insert(offset, _, _) = $0 { offset } else { -1 } })
    var edits: [LineEdit] = [], left = 0, right = 0
    while left < base.count || right < changed.count {
        guard removed.contains(left) || inserted.contains(right) else { left += 1; right += 1; continue }
        var edit = LineEdit(start: left, end: left, replacement: [])
        while removed.contains(left) || inserted.contains(right) {
            if removed.contains(left) { left += 1 } else { edit.replacement.append(changed[right]); right += 1 }
        }
        edit.end = left
        edits.append(edit)
    }
    return edits
}
