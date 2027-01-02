import OverstoryWorkspace
import Testing

@Suite("Merging a text by lines")
struct LineMergeTests {
    @Test("Changes to different lines are both kept", arguments: [
        ("a\nb\nc\n", "A\nb\nc\n", "a\nb\nC\n", "A\nb\nC\n"),
        ("a\nb\nc", "a\nb\nc\nmine", "zero\na\nb\nc", "zero\na\nb\nc\nmine"),
        ("a\nb\nc\n", "a\nc\n", "a\nb\nc\nd\n", "a\nc\nd\n"),
        ("a\nb\n", "a\nx\nb\n", "a\nB\n", "a\nx\nB\n"),
        ("", "mine\n", "", "mine\n"),
        ("a\n", "same\n", "same\n", "same\n"),
    ])
    func merges(base: String, candidate: String, current: String, expected: String) {
        #expect(mergeLines(base: base, candidate: candidate, current: current) == expected)
    }

    @Test("Different changes to one line don't merge", arguments: [
        ("a\nb\n", "A\nb\n", "ä\nb\n"), ("", "mine", "theirs"), ("a\nb\nc\n", "a\nc\n", "a\nB\nc\n"), ("a\n", "a\nx\n", "a\ny\n"),
    ])
    func conflicts(base: String, candidate: String, current: String) {
        #expect(mergeLines(base: base, candidate: candidate, current: current) == nil)
    }
}
