import Foundation
import NaturalLanguage

struct Publication: Decodable {
    let id: String
    let title: String
}
let inputs = try JSONDecoder().decode([Publication].self, from: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
let recognizer = NLLanguageRecognizer()
var output: [String: String] = [:]
for input in inputs {
    let title = input.title.replacingOccurrences(of: "<[^>]*>", with: " ", options: .regularExpression)
    let words = title.split(whereSeparator: { !$0.isLetter })
    guard words.count >= 4, title.filter(\.isLetter).count >= 18, Set(words.map { $0.lowercased() }).count >= 3 else { continue }
    recognizer.reset()
    recognizer.processString(title)
    let candidates = recognizer.languageHypotheses(withMaximum: 2).sorted { $0.value > $1.value }
    guard let best = candidates.first, (best.value >= 0.84 && best.value - (candidates.dropFirst().first?.value ?? 0) >= 0.65),
          best.key != .undetermined else { continue }
    output[input.id] = best.key.rawValue
}
let encoder = JSONEncoder()
encoder.outputFormatting = .sortedKeys
try encoder.encode(output).write(to: URL(fileURLWithPath: CommandLine.arguments[2]), options: .atomic)
