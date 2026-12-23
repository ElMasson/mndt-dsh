"""Close every door of a process, then run a document's reader in it.

    python3 -I isolate.py <landlock-run> <data-bytes> <cpu-seconds> --ro <path>... -- <argv>...

The reader opens files nobody vetted. What it needs is its input (its standard
input, already open) and its own code. So, before it starts: no socket of any
kind, no signal to another process, no tracing (seccomp), no file but the paths
given, read-only (landlock-run, from the image), bounded memory and processor
time, nothing written. Any of it that cannot be set: nothing runs (exit 126).
"""
import ctypes
import os
import platform
import resource
import struct
import sys

# By machine: the audit architecture, then the system calls refused.
# socket, socketpair, connect, bind, listen, accept, accept4, ptrace, process_vm_readv,
# process_vm_writev, kill, tkill, tgkill, unshare, mount, setns, bpf, perf_event_open, keyctl, add_key, request_key, userfaultfd
CALLS = {
    'x86_64': (0xC000003E, [41, 53, 42, 49, 50, 43, 288, 101, 310, 311, 62, 200, 234, 272, 165, 308, 321, 298, 250, 248, 249, 323]),
    'aarch64': (0xC00000B7, [198, 199, 203, 200, 201, 202, 242, 117, 270, 271, 129, 130, 131, 97, 40, 268, 280, 241, 219, 217, 218, 282]),
}
# The same number on both: pidfd_send_signal, io_uring_setup, io_uring_enter, io_uring_register, pidfd_open, pidfd_getfd.
COMMON = [424, 425, 426, 427, 434, 438]
PR_SET_SECCOMP, PR_SET_NO_NEW_PRIVS, SECCOMP_MODE_FILTER = 22, 38, 2
ALLOW, KILL, REFUSE = 0x7FFF0000, 0x80000000, 0x00050000 | 1  # EPERM


def instruction(code, true, false, value):
    return struct.pack('HBBI', code, true, false, value)


def refuse_calls():
    """Refuse the calls above to this process and to all it becomes."""
    arch, numbers = CALLS[platform.machine()]
    numbers = numbers + COMMON
    program = [
        instruction(0x20, 0, 0, 4), instruction(0x15, 1, 0, arch), instruction(0x06, 0, 0, KILL),
        instruction(0x20, 0, 0, 0),
        # x86-64's second numbering of the same calls (x32).
        instruction(0x35, 0, 1, 0x40000000), instruction(0x06, 0, 0, KILL),
    ]
    for index, number in enumerate(numbers):
        program.append(instruction(0x15, len(numbers) - index, 0, number))
    program += [instruction(0x06, 0, 0, ALLOW), instruction(0x06, 0, 0, REFUSE)]
    code = ctypes.create_string_buffer(b''.join(program))

    class Filter(ctypes.Structure):
        _fields_ = [('length', ctypes.c_ushort), ('filter', ctypes.c_void_p)]

    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), 'no_new_privs')
    if libc.prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ctypes.byref(Filter(len(program), ctypes.addressof(code))), 0, 0) != 0:
        raise OSError(ctypes.get_errno(), 'seccomp')


def main():
    launcher, data, cpu, *rest = sys.argv[1:]
    for limit, value in ((resource.RLIMIT_DATA, int(data)), (resource.RLIMIT_CPU, int(cpu)), (resource.RLIMIT_FSIZE, 0),
                         (resource.RLIMIT_CORE, 0), (resource.RLIMIT_NOFILE, 128)):
        resource.setrlimit(limit, (value, value))
    os.closerange(3, 65536)
    os.chdir('/')
    # The machine's own OpenSSL settings are out of reach: none is read.
    refuse_calls()
    os.execve(launcher, [launcher, *rest], {'LANG': 'C.UTF-8', 'OPENSSL_CONF': '/dev/null'})


try:
    main()
except BaseException as error:  # noqa: BLE001 - whatever failed, nothing runs
    print(f'isolate: {type(error).__name__}', file=sys.stderr)
    sys.exit(126)
