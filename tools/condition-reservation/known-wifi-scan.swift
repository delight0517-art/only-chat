import CoreWLAN
import Foundation

struct Result: Encodable {
    let available: Bool
    let currentIsKnown: Bool?
    let alternateSavedNetworkCount: Int?
    let error: String?
}

func emit(_ result: Result, exitCode: Int32 = 0) -> Never {
    let encoder = JSONEncoder()
    if let data = try? encoder.encode(result), let text = String(data: data, encoding: .utf8) {
        print(text)
    } else {
        print("{\"available\":false,\"currentIsKnown\":null,\"alternateSavedNetworkCount\":null,\"error\":\"encode_failed\"}")
    }
    exit(exitCode)
}

guard let wifi = CWWiFiClient.shared().interface(), let interfaceName = wifi.interfaceName else {
    emit(Result(available: false, currentIsKnown: nil, alternateSavedNetworkCount: nil, error: "wifi_interface_unavailable"), exitCode: 1)
}

let process = Process()
process.executableURL = URL(fileURLWithPath: "/usr/sbin/networksetup")
process.arguments = ["-listpreferredwirelessnetworks", interfaceName]
let output = Pipe()
process.standardOutput = output
process.standardError = Pipe()
do {
    try process.run()
    process.waitUntilExit()
} catch {
    emit(Result(available: false, currentIsKnown: nil, alternateSavedNetworkCount: nil, error: "saved_network_list_unavailable"), exitCode: 1)
}
guard process.terminationStatus == 0,
      let text = String(data: output.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) else {
    emit(Result(available: false, currentIsKnown: nil, alternateSavedNetworkCount: nil, error: "saved_network_list_unavailable"), exitCode: 1)
}

let saved = Set(text.split(whereSeparator: \.isNewline).dropFirst().map { line in
    line.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "* ", with: "")
}.filter { !$0.isEmpty })
guard !saved.isEmpty else {
    emit(Result(available: false, currentIsKnown: nil, alternateSavedNetworkCount: nil, error: "no_saved_networks"), exitCode: 1)
}

do {
    let visible = try wifi.scanForNetworks(withSSID: nil)
    let current = wifi.ssid()
    let knownVisible = Set(visible.compactMap(\.ssid)).intersection(saved)
    let alternateCount = knownVisible.filter { $0 != current }.count
    emit(Result(available: true, currentIsKnown: current.map(saved.contains), alternateSavedNetworkCount: alternateCount, error: nil))
} catch {
    emit(Result(available: false, currentIsKnown: nil, alternateSavedNetworkCount: nil, error: "wifi_scan_unavailable"), exitCode: 1)
}
