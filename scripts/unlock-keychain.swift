// Unlocks the release signing keychain with a password read through
// opchain's value relay, so the password never appears in argv, a file, a
// shell variable or an environment.
//
// Usage: unlock-keychain <keychain> <op://reference>
//
// The relay runs in its own process group, set at spawn. The helper waits
// for it without reaping it, kills the group, then reaps it and reads the
// pipe to EOF, as SECURITY.md asks of a relay caller. A stop signal kills the
// group and exits with 128 plus the signal number.
//
// UNLOCK_KEYCHAIN_DRY_RUN=1 stops before the keychain and prints only the
// password's length; the tests use it.

import Darwin
import Foundation
import Security

func fail(_ message: String) -> Never {
  FileHandle.standardError.write(Data("error: \(message)\n".utf8))
  exit(1)
}

let arguments = CommandLine.arguments
guard arguments.count == 3, arguments[2].hasPrefix("op://") else {
  fail("usage: unlock-keychain <keychain> <op://reference>")
}
let keychainPath = arguments[1]
let reference = arguments[2]

// The relay's process group while it may still have members; the stop
// handler reads it.
var relayGroup: pid_t = 0
let stopSignals: [Int32] = [SIGTERM, SIGINT, SIGHUP]
for stop in stopSignals {
  signal(stop) { received in
    if relayGroup > 0 { kill(-relayGroup, SIGKILL) }
    _exit(128 + received)
  }
}

// A stop that lands before the relay's pid is recorded waits until it is.
var blocked = sigset_t()
sigemptyset(&blocked)
for stop in stopSignals { sigaddset(&blocked, stop) }
var previousMask = sigset_t()
sigprocmask(SIG_BLOCK, &blocked, &previousMask)

var ends: [Int32] = [0, 0]
guard pipe(&ends) == 0 else { fail("could not create a pipe") }
// Move both ends clear of descriptor 3 and mark them close-on-exec, so the
// relay inherits the write end only as descriptor 3.
let readEnd = fcntl(ends[0], F_DUPFD_CLOEXEC, 10)
let writeEnd = fcntl(ends[1], F_DUPFD_CLOEXEC, 10)
close(ends[0])
close(ends[1])
guard readEnd >= 10, writeEnd >= 10 else { fail("could not prepare the pipe") }

var actions: posix_spawn_file_actions_t? = nil
posix_spawn_file_actions_init(&actions)
posix_spawn_file_actions_adddup2(&actions, writeEnd, 3)
posix_spawn_file_actions_addopen(&actions, 1, "/dev/null", O_WRONLY, 0)
var attributes: posix_spawnattr_t? = nil
posix_spawnattr_init(&attributes)
posix_spawnattr_setflags(
  &attributes,
  Int16(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF))
posix_spawnattr_setpgroup(&attributes, 0)
var childMask = sigset_t()
sigemptyset(&childMask)
posix_spawnattr_setsigmask(&attributes, &childMask)
posix_spawnattr_setsigdefault(&attributes, &blocked)

let relayArguments = [
  "opchain", "primary", "--read", "--value-fd", "3", "op", "read", reference,
]
var argv: [UnsafeMutablePointer<CChar>?] = relayArguments.map { strdup($0) } + [nil]
var relay: pid_t = 0
let spawnError = posix_spawnp(&relay, "opchain", &actions, &attributes, &argv, environ)
close(writeEnd)
if spawnError == 0 { relayGroup = relay }
sigprocmask(SIG_SETMASK, &previousMask, nil)
guard spawnError == 0 else {
  fail("could not start opchain: \(String(cString: strerror(spawnError)))")
}

// Wait without reaping, so the group's id cannot be reused before the kill.
var info = siginfo_t()
while waitid(P_PID, id_t(relay), &info, WEXITED | WNOWAIT) != 0 {
  if errno != EINTR { fail("could not wait for opchain") }
}
kill(-relay, SIGKILL)
relayGroup = 0
var status: Int32 = 0
while waitpid(relay, &status, 0) == -1 && errno == EINTR {}

// Every write end is closed now, so the read ends at EOF.
var password = [UInt8](FileHandle(fileDescriptor: readEnd, closeOnDealloc: true).readDataToEndOfFile())
defer { for index in password.indices { password[index] = 0 } }
let exited = status & 0x7f == 0
let code = (status >> 8) & 0xff
guard exited && code == 0 else {
  fail("opchain could not read the signing-keychain password (status \(status))")
}
// `op read` ends the value with one newline.
if password.last == 0x0A { password.removeLast() }
guard !password.isEmpty else { fail("no signing-keychain password arrived") }

if ProcessInfo.processInfo.environment["UNLOCK_KEYCHAIN_DRY_RUN"] == "1" {
  print("read \(password.count) bytes")
  exit(0)
}

var opened: SecKeychain?
guard SecKeychainOpen(keychainPath, &opened) == errSecSuccess, let keychain = opened else {
  fail("could not open the signing keychain")
}
// usePassword true: a wrong password fails here and never opens a dialog.
let unlockStatus = password.withUnsafeBufferPointer {
  SecKeychainUnlock(keychain, UInt32($0.count), $0.baseAddress, true)
}
guard unlockStatus == errSecSuccess else {
  fail("could not unlock the signing keychain (\(unlockStatus))")
}
