import Foundation
#if !canImport(FoundationModels)
#error("FoundationModels SDK required")
#endif
import FoundationModels

struct ExampleTurn: Decodable {
    let prompt: String
    let response: String
}

struct Request: Decodable {
    let id: Int
    let text: String
    let framedText: String?
    let instructions: String
    let prefixes: [String]?
    let example: ExampleTurn?
}

struct Reply: Encodable {
    var id: Int? = nil
    var ok = true
    var available: Bool? = nil
    var reason: String? = nil
    var text: String? = nil
    var prefixCount = 0
    var code: String? = nil
}

let encoder = JSONEncoder()
let decoder = JSONDecoder()

func send(_ reply: Reply) {
    guard let data = try? encoder.encode(reply) else { return }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0A]))
}

@available(macOS 26.0, *)
func makeModel() -> SystemLanguageModel {
    SystemLanguageModel(useCase: .general, guardrails: .permissiveContentTransformations)
}

func probe() -> Reply {
    guard #available(macOS 26.0, *) else { return Reply(available: false, reason: "unsupportedOS") }
    let model = makeModel()
    switch model.availability {
    case .available:
        return model.supportedLanguages.isEmpty
            ? Reply(available: false, reason: "unavailable")
            : Reply(available: true)
    case .unavailable(let reason):
        switch reason {
        case .deviceNotEligible: return Reply(available: false, reason: "deviceNotEligible")
        case .appleIntelligenceNotEnabled: return Reply(available: false, reason: "notEnabled")
        case .modelNotReady: return Reply(available: false, reason: "modelNotReady")
        @unknown default: return Reply(available: false, reason: "unavailable")
        }
    }
}

@available(macOS 26.0, *)
func buildSeed(_ request: Request, includeExample: Bool) -> [Transcript.Entry] {
    var entries: [Transcript.Entry] = [
        .instructions(Transcript.Instructions(
            segments: [.text(Transcript.TextSegment(content: request.instructions))],
            toolDefinitions: []
        ))
    ]
    if includeExample, let ex = request.example, !ex.prompt.isEmpty, !ex.response.isEmpty {
        entries.append(.prompt(Transcript.Prompt(
            segments: [.text(Transcript.TextSegment(content: ex.prompt))]
        )))
        entries.append(.response(Transcript.Response(
            assetIDs: [],
            segments: [.text(Transcript.TextSegment(content: ex.response))]
        )))
    }
    return entries
}

@available(macOS 26.0, *)
func prepareContext(_ request: Request, model: SystemLanguageModel) async -> ([Transcript.Entry], Int) {
    let basePrompt = request.framedText ?? request.text
    let instructionsOnly = buildSeed(request, includeExample: false)
    let withExample = buildSeed(request, includeExample: true)
    let hasExample = withExample.count > instructionsOnly.count
    let prefixes = request.prefixes ?? []

    // Leave room for a complete rewrite, message framing and punctuation.
    #if compiler(>=6.3)
    if #available(macOS 26.4, *) {
        do {
            let rawTokens = try await model.tokenCount(for: request.text)
            let basePromptTokens = try await model.tokenCount(for: basePrompt)
            var seed = instructionsOnly
            var seedTokens = try await model.tokenCount(for: instructionsOnly)
            if hasExample {
                let candidateTokens = try await model.tokenCount(for: withExample)
                if candidateTokens + basePromptTokens + rawTokens + 192 <= model.contextSize {
                    seed = withExample
                    seedTokens = candidateTokens
                }
            }
            guard !prefixes.isEmpty else { return (seed, 0) }
            let budget = model.contextSize - seedTokens - rawTokens - 192
            guard budget > basePromptTokens else { return (seed, 0) }
            // The common case only needs to check the largest candidate.
            var low = 0, high = prefixes.count
            var candidate = high
            while low < high {
                let length = try await model.tokenCount(for: prefixes[candidate - 1] + basePrompt)
                if length <= budget { low = candidate } else { high = candidate - 1 }
                candidate = (low + high + 1) / 2
            }
            return (seed, low)
        } catch { return (instructionsOnly, 0) }
    }
    #endif
    let instBytes = request.instructions.utf8.count
    let exBytes = hasExample ? (request.example!.prompt.utf8.count + request.example!.response.utf8.count) : 0
    let reserve = basePrompt.utf8.count + request.text.utf8.count + 192
    let useExample = hasExample && (4096 - instBytes - exBytes - reserve >= 0)
    let seed = useExample ? withExample : instructionsOnly
    guard !prefixes.isEmpty else { return (seed, 0) }
    let bytes = 4096 - instBytes - (useExample ? exBytes : 0) - reserve
    let count = prefixes.lastIndex(where: { $0.utf8.count <= bytes }).map { $0 + 1 } ?? 0
    return (seed, count)
}

func polish(_ request: Request) async -> Reply {
    guard #available(macOS 26.0, *) else { return Reply(id: request.id, ok: false, code: "unavailable") }
    let model = makeModel()
    guard model.isAvailable, !model.supportedLanguages.isEmpty else {
        return Reply(id: request.id, ok: false, code: "unavailable")
    }
    do {
        // Fresh session per dictation: never carry transcript history or tools across requests.
        let (seed, count) = await prepareContext(request, model: model)
        let session = LanguageModelSession(model: model, transcript: Transcript(entries: seed))
        let basePrompt = request.framedText ?? request.text
        let prefix = count > 0 ? request.prefixes?[count - 1] ?? "" : ""
        let response = try await session.respond(to: prefix + basePrompt, options: GenerationOptions(samplingMode: .greedy))
        return Reply(id: request.id, text: response.content, prefixCount: count)
    } catch {
        return Reply(id: request.id, ok: false, code: model.isAvailable ? "failed" : "unavailable")
    }
}

if CommandLine.arguments.contains("--probe") {
    send(probe())
    exit(0)
}

while let line = readLine(strippingNewline: true) {
    if line.isEmpty { continue }
    guard let data = line.data(using: .utf8), let request = try? decoder.decode(Request.self, from: data) else { exit(1) }
    send(await polish(request))
}
