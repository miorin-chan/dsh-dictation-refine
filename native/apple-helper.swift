import Foundation
#if !canImport(FoundationModels)
#error("FoundationModels SDK required")
#endif
import FoundationModels

struct Request: Decodable {
    let id: Int
    let text: String
    let instructions: String
    let prefixes: [String]?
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

func probe() -> Reply {
    guard #available(macOS 26.0, *) else { return Reply(available: false, reason: "unsupportedOS") }
    let model = SystemLanguageModel.default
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
func selectPrefix(_ request: Request, model: SystemLanguageModel) async -> Int {
    guard let prefixes = request.prefixes, !prefixes.isEmpty else { return 0 }
    // Leave room for a complete rewrite, message framing and punctuation.
    #if compiler(>=6.3)
    if #available(macOS 26.4, *) {
        do {
            let original = try await model.tokenCount(for: request.text)
            let fixed = try await model.tokenCount(for: Instructions(request.instructions))
            let budget = model.contextSize - fixed - original - 192
            guard budget > original else { return 0 }
            // The common case only needs to check the largest candidate.
            var low = 0, high = prefixes.count
            var candidate = high
            while low < high {
                let length = try await model.tokenCount(for: prefixes[candidate - 1] + request.text)
                if length <= budget { low = candidate } else { high = candidate - 1 }
                candidate = (low + high + 1) / 2
            }
            return low
        } catch { return 0 }
    }
    #endif
    let bytes = 4096 - request.instructions.utf8.count - 2 * request.text.utf8.count - 192
    return prefixes.lastIndex(where: { $0.utf8.count <= bytes }).map { $0 + 1 } ?? 0
}

func polish(_ request: Request) async -> Reply {
    guard #available(macOS 26.0, *) else { return Reply(id: request.id, ok: false, code: "unavailable") }
    let model = SystemLanguageModel.default
    guard model.isAvailable, !model.supportedLanguages.isEmpty else {
        return Reply(id: request.id, ok: false, code: "unavailable")
    }
    do {
        // Fresh session per dictation: never carry transcript history or tools across requests.
        let session = LanguageModelSession(model: model, instructions: request.instructions)
        let count = await selectPrefix(request, model: model)
        let prefix = count > 0 ? request.prefixes?[count - 1] ?? "" : ""
        let response = try await session.respond(to: prefix + request.text, options: GenerationOptions(sampling: .greedy))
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
