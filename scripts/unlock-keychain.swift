// Unlocks the release signing keychain with a password read through
// opchain's value relay, so the password never appears in argv, a file, a
// shell variable or an environment.
//
// Usage: unlock-keychain <keychain> <op://reference>
//
// The relay runs in its own process group, set at spawn. The helper reads
// the pipe while the relay runs, then, once the relay has exited but before
// it is reaped, kills the group and reads the rest to EOF, as SECURITY.md
// asks of a relay caller. No code runs in a signal handler: stop signals,
// the release script's exit, the pipe and the relay are all watched in one
// kqueue loop. A stop signal kills the relay's group and exits with 128 plus
// the signal number; the script's exit kills it and exits 1. Neither unlocks.
//
// Built with -D UNLOCK_KEYCHAIN_DRY_RUN (tests only), it stops before the
// keychain, prints only the password's length, and gives the relay 3 s, not 60.

import Darwin
import Foundation
import Security

let maxPasswordBytes = 4096
let chunkBytes = 1024
#if UNLOCK_KEYCHAIN_DRY_RUN
  let relayDeadlineNanos: UInt64 = 3_000_000_000
#else
  let relayDeadlineNanos: UInt64 = 60_000_000_000
#endif
let eofDeadlineNanos: UInt64 = 5_000_000_000

/// A monotonic clock, so a wall-clock change cannot stretch a deadline.
func now() -> UInt64 { clock_gettime_nsec_np(CLOCK_UPTIME_RAW) }

func fail(_ message: String) -> Never {
  FileHandle.standardError.write(Data("error: \(message)\n".utf8))
  exit(1)
}

func check(_ error: Int32, _ what: String) {
  if error != 0 { fail("\(what): \(String(cString: strerror(error)))") }
}

let arguments = CommandLine.arguments
guard arguments.count == 3, arguments[2].hasPrefix("op://") else {
  fail("usage: unlock-keychain <keychain> <op://reference>")
}
let keychainPath = arguments[1]
let reference = arguments[2]

let queue = kqueue()
guard queue >= 0 else { fail("could not create a kqueue") }

func watch(_ ident: UInt, _ filter: Int32, _ fflags: UInt32 = 0) -> Bool {
  var change = kevent(
    ident: ident, filter: Int16(filter), flags: UInt16(EV_ADD | EV_ENABLE),
    fflags: fflags, data: 0, udata: nil)
  return kevent(queue, &change, 1, nil, 0, nil) == 0
}

// The queue records each stop signal once it is watched; ignoring the signal
// then stops its default action. A stop before this point ends the helper
// before it has started anything.
let stopSignals: [Int32] = [SIGTERM, SIGINT, SIGHUP]
for stop in stopSignals {
  guard watch(UInt(stop), EVFILT_SIGNAL) else { fail("could not watch stop signals") }
  signal(stop, SIG_IGN)
}
let parent = getppid()
guard parent > 1, watch(UInt(parent), EVFILT_PROC, NOTE_EXIT) else {
  fail("the release script is gone")
}

var ends: [Int32] = [0, 0]
guard pipe(&ends) == 0 else { fail("could not create a pipe") }
// Clear of descriptor 3 and close-on-exec, so the relay inherits the write
// end only as descriptor 3.
let readEnd = fcntl(ends[0], F_DUPFD_CLOEXEC, 10)
let writeEnd = fcntl(ends[1], F_DUPFD_CLOEXEC, 10)
close(ends[0])
close(ends[1])
guard readEnd >= 10, writeEnd >= 10 else { fail("could not prepare the pipe") }
guard fcntl(readEnd, F_SETFL, O_NONBLOCK) == 0 else { fail("could not prepare the pipe") }

var actions: posix_spawn_file_actions_t? = nil
check(posix_spawn_file_actions_init(&actions), "spawn setup")
check(posix_spawn_file_actions_adddup2(&actions, writeEnd, 3), "spawn setup")
check(posix_spawn_file_actions_addopen(&actions, 1, "/dev/null", O_WRONLY, 0), "spawn setup")
var attributes: posix_spawnattr_t? = nil
check(posix_spawnattr_init(&attributes), "spawn setup")
check(
  posix_spawnattr_setflags(
    &attributes, Int16(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF)),
  "spawn setup")
check(posix_spawnattr_setpgroup(&attributes, 0), "spawn setup")
var childMask = sigset_t()
sigemptyset(&childMask)
check(posix_spawnattr_setsigmask(&attributes, &childMask), "spawn setup")
// The relay gets the default action for the signals this helper ignores.
var childDefaults = sigset_t()
sigemptyset(&childDefaults)
for stop in stopSignals { sigaddset(&childDefaults, stop) }
check(posix_spawnattr_setsigdefault(&attributes, &childDefaults), "spawn setup")

let relayArguments = [
  "opchain", "primary", "--read", "--value-fd", "3", "op", "read", reference,
]
var argv: [UnsafeMutablePointer<CChar>?] = relayArguments.map { strdup($0) } + [nil]
var relay: pid_t = 0
let spawnError = posix_spawnp(&relay, "opchain", &actions, &attributes, &argv, environ)
close(writeEnd)
check(spawnError, "could not start opchain")

// Reserved up front so appending never reallocates and frees an unwiped copy:
// drain stops once the value passes maxPasswordBytes, one chunk at most later.
var password: [UInt8] = []
password.reserveCapacity(maxPasswordBytes + chunkBytes)
// Once reaped, the relay's pid and group id may be reused: never signal them.
var relayReaped = false

/// Kills the relay's group and reaps the relay. The relay is not reaped
/// before the kill, so its group id cannot have been reused.
func endRelay() {
  if relayReaped { return }
  // ESRCH: nothing left. EPERM: macOS's answer when only the unreaped leader
  // remains. A writer that left the group is caught by the EOF deadline.
  if kill(-relay, SIGKILL) != 0 && errno != ESRCH && errno != EPERM {
    fail("could not stop opchain's process group: \(String(cString: strerror(errno)))")
  }
}

func reapRelay() -> Int32 {
  var status: Int32 = 0
  var reaped: pid_t
  repeat { reaped = waitpid(relay, &status, 0) } while reaped == -1 && errno == EINTR
  guard reaped == relay else { fail("could not wait for opchain") }
  relayReaped = true
  return status
}

func wipe() { for index in password.indices { password[index] = 0 } }

func stop(_ code: Int32, _ message: String? = nil) -> Never {
  endRelay()
  if !relayReaped { _ = reapRelay() }
  wipe()
  if let message { FileHandle.standardError.write(Data("error: \(message)\n".utf8)) }
  exit(code)
}

/// Reads what the pipe holds now. False at EOF.
func drain() -> Bool {
  var chunk = [UInt8](repeating: 0, count: chunkBytes)
  while true {
    let count = read(readEnd, &chunk, chunk.count)
    if count > 0 {
      password += chunk[0..<count]
      for index in chunk.indices { chunk[index] = 0 }
      if password.count > maxPasswordBytes { stop(1, "the signing-keychain password is too long") }
    } else if count == 0 {
      return false
    } else if errno == EAGAIN {
      return true
    } else if errno != EINTR {
      stop(1, "could not read the signing-keychain password")
    }
  }
}

func relayExited() -> Bool {
  var info = siginfo_t()
  let result = waitid(P_PID, id_t(relay), &info, WEXITED | WNOHANG | WNOWAIT)
  if result != 0 && errno != EINTR { stop(1, "could not wait for opchain") }
  return result == 0 && info.si_pid == relay
}

guard watch(UInt(readEnd), EVFILT_READ) else { stop(1, "could not watch the pipe") }
var pipeOpen = true
let noEvent = kevent(ident: 0, filter: 0, flags: 0, fflags: 0, data: 0, udata: nil)
var events = Array(repeating: noEvent, count: 8)

/// Handles one round of events, waiting up to 50 ms, or not at all when
/// `wait` is false. The pipe is read whenever it is readable.
func poll(wait: Bool = true) {
  var timeout = timespec(tv_sec: 0, tv_nsec: wait ? 50_000_000 : 0)
  let count = kevent(queue, nil, 0, &events, Int32(events.count), &timeout)
  if count < 0 {
    if errno == EINTR { return }
    stop(1, "could not wait for events")
  }
  for event in events.prefix(Int(count)) {
    switch Int32(event.filter) {
    case EVFILT_SIGNAL: stop(128 + Int32(event.ident))
    case EVFILT_PROC: stop(1, "the release script exited")
    case EVFILT_READ where pipeOpen: pipeOpen = drain()
    default: break
    }
  }
  if getppid() != parent { stop(1, "the release script exited") }
}

let relayDeadline = now() + relayDeadlineNanos
while !relayExited() {
  if now() > relayDeadline { stop(1, "opchain did not finish within \(relayDeadlineNanos / 1_000_000_000) s") }
  poll()
}
// The relay has exited but is not reaped: kill its group, then read to EOF.
endRelay()
let eofDeadline = now() + eofDeadlineNanos
while pipeOpen {
  pipeOpen = drain()
  if pipeOpen {
    if now() > eofDeadline { stop(1, "the relay's pipe stayed open") }
    poll()
  }
}
let status = reapRelay()
close(readEnd)
let exitedNormally = status & 0x7f == 0
guard exitedNormally && (status >> 8) & 0xff == 0 else {
  stop(1, "opchain could not read the signing-keychain password (status \(status))")
}
// `op read` ends the value with one newline.
if password.last == 0x0A { password.removeLast() }
guard !password.isEmpty else { fail("no signing-keychain password arrived") }
// A stop or the script's exit already queued wins over the unlock.
poll(wait: false)

#if UNLOCK_KEYCHAIN_DRY_RUN
  print("read \(password.count) bytes")
  exit(0)
#else
  var opened: SecKeychain?
  guard SecKeychainOpen(keychainPath, &opened) == errSecSuccess, let keychain = opened else {
    wipe()
    fail("could not open the signing keychain")
  }
  // usePassword true: a wrong password fails here and never opens a dialog.
  let unlockStatus = password.withUnsafeBufferPointer {
    SecKeychainUnlock(keychain, UInt32($0.count), $0.baseAddress, true)
  }
  wipe()
  guard unlockStatus == errSecSuccess else {
    fail("could not unlock the signing keychain (\(unlockStatus))")
  }
#endif
