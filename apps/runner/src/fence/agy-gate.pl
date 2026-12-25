#!/usr/bin/perl
# The start gate for a Google run (BOS-4549): agy itself may start one program, Boss Man's own `bash`.
#
#   agy-gate.pl --probe
#       prints {"ok":true,"error":null} and exits 0 when this machine can do it, else ok false and why.
#   agy-gate.pl --bin AGY --dir DIR -- CMD ARGS...
#       runs CMD (the fence helper, or AGY itself) with DIR first on PATH and decides every program start under it.
#
# Why: agy starts what a project's own files name (.agents/hooks.json, .agents/mcp_config.json, .agents/plugins) by itself, with
# no permission request, and those programs run beside agy, where the run's Google sign-in and tool-server logins can be read.
# A tool server can be named by its full path, so no PATH trick catches it. The kernel asks this program about every execve
# under it (seccomp user notification, Linux 5.5+) and it answers:
#   - until CMD has become AGY: yes (the fence helper is Boss Man's own);
#   - a program other than agy asks (a command's own children): yes, they are in the command fence already;
#   - agy asks for DIR/bash with a terminal as its input (how it starts a command, after its permission request): yes;
#   - agy asks for DIR/sh, which does nothing (it runs hooks with it; a refused hook would fail every tool call): yes;
#   - anything else agy asks for, or an asker that can't be identified: no ("Permission denied").
#
# This limits what agy does on its own; it is no fence against code inside agy. It stays outside the run's fence, so nothing in
# the run can reach it, and agy is killed if it goes.
#
# Two kinds of ordinary program are refused with it (BOS-4718): one that made itself non-dumpable can't start another, because
# the kernel then hides which program it is and it can't be told from agy; one that wants a notification filter of its own gets
# EBUSY, as Linux allows one per process tree.
use strict;
use warnings;
use POSIX ();

sub fail { print STDERR "agy-gate: $_[0]\n"; exit 125 }

# audit architecture and system call numbers; only architectures listed here can run Google's agy.
my %NR = (
  x86_64  => { arch => 0xC000003E, execve => 59, execveat => 322, seccomp => 317, prctl => 157, ioctl => 16 },
  aarch64 => { arch => 0xC00000B7, execve => 221, execveat => 281, seccomp => 277, prctl => 167, ioctl => 29 },
);
my $machine = (POSIX::uname())[4];
my $nr = $NR{$machine};

# Puts the filter on this process (and so on everything it starts) and returns the listener, or undef and why.
sub listen_for_starts {
  return (undef, "unsupported architecture $machine") unless $nr;
  my @code = (
    [0x20, 0, 0, 4], [0x15, 0, 3, $nr->{arch}],                                  # another architecture's calls: allow
    [0x20, 0, 0, 0], [0x15, 2, 0, $nr->{execve}], [0x15, 1, 0, $nr->{execveat}],
    [0x06, 0, 0, 0x7fff0000],                                                    # SECCOMP_RET_ALLOW
    [0x06, 0, 0, 0x7fc00000],                                                    # SECCOMP_RET_USER_NOTIF
  );
  my $prog = join '', map { pack 'SCCL', @$_ } @code;
  my $fprog = pack 'Sx6P', scalar(@code), $prog;
  syscall($nr->{prctl}, 38, 1, 0, 0, 0) == 0 or return (undef, "prctl(PR_SET_NO_NEW_PRIVS): $!");
  # SECCOMP_SET_MODE_FILTER with NEW_LISTENER | WAIT_KILLABLE_RECV (5.19), else without the second.
  my $fd = syscall($nr->{seccomp}, 1, 8 | 32, $fprog);
  $fd = syscall($nr->{seccomp}, 1, 8, $fprog) if $fd < 0;
  return $fd < 0 ? (undef, "seccomp: $!") : ($fd, undef);
}

my ($bin, $dir);
while (@ARGV) {
  my $a = shift @ARGV;
  last if $a eq '--';
  if ($a eq '--probe') {
    my ($fd, $err) = listen_for_starts();
    $err =~ s/["\\]//g if defined $err;
    print defined $fd ? qq({"ok":true,"error":null}\n) : qq({"ok":false,"error":"$err"}\n);
    exit 0;
  }
  elsif ($a eq '--bin') { $bin = shift @ARGV }
  elsif ($a eq '--dir') { $dir = shift @ARGV }
  else { fail("unknown option $a") }
}
fail("usage: agy-gate.pl --bin AGY --dir DIR -- CMD ARGS...") unless @ARGV && defined $bin && defined $dir;

my ($listener, $why) = listen_for_starts();
fail("this machine can't check what Google's agy starts ($why)") unless defined $listener;

my $me = $$;
my $pid = fork();
fail("fork: $!") unless defined $pid;
if (!$pid) {
  POSIX::close($listener);
  syscall($nr->{prctl}, 1, 9, 0, 0, 0);    # PR_SET_PDEATHSIG, SIGKILL: agy never outlives its gate
  POSIX::_exit(125) if getppid() != $me;
  $ENV{PATH} = defined $ENV{PATH} && length $ENV{PATH} ? "$dir:$ENV{PATH}" : $dir;
  exec { $ARGV[0] } @ARGV or do { print STDERR "agy-gate: can't run $ARGV[0]: $!\n"; POSIX::_exit(125) };
}
# agy's own input and output belong to agy alone, so the runner sees them close when it ends.
POSIX::close(0);
POSIX::close(1);
for my $s (qw(TERM INT HUP)) { $SIG{$s} = sub { kill $s, $pid } }
my $ended = 0;
$SIG{CHLD} = sub { $ended = 1 };

sub same { my @s = stat($_[0]); @s ? "$s[0]:$s[1]" : undef }    # which file a path is: device and inode

# The string at an address in a process's memory: the program it asks to start.
sub string_at {
  my ($p, $addr) = @_;
  open(my $m, '<:raw', "/proc/$p/mem") or return undef;
  my $out = '';
  while (length($out) < 4096) {
    my $at = $addr + length $out;
    sysseek($m, $at, 0) // return undef;
    my $n = sysread($m, my $b, 4096 - ($at % 4096)) or return undef;
    my $z = index($b, "\0");
    return $out . substr($b, 0, $z) if $z >= 0;
    $out .= $b;
  }
  return undef;
}

# One line per program agy was kept from starting, for the runner's log: its name only (git, which agy starts for itself, left out).
my %told;
sub note_skipped {
  my ($path) = @_;
  my ($name) = ($path // '') =~ m{([^/]+)$};
  $name = 'unknown' unless defined $name;
  $name =~ s/[^A-Za-z0-9._-]/_/g;
  $name = substr($name, 0, 60);
  return if $name eq 'git' || $told{$name}++ || keys %told > 10;
  print STDERR "agy-gate: skipped $name\n";
}

my ($agy, $started) = (undef, 0);
sub allowed {
  my ($p, $call, $addr) = @_;
  if (!$started) {
    $started = 1 if $p == $pid && $call == $nr->{execve} && (string_at($p, $addr) // '') eq $bin;
    return 1;
  }
  $agy //= same("/proc/$pid/exe") // same($bin);
  my $who = same("/proc/$p/exe");
  return 1 if defined $who && defined $agy && $who ne $agy;
  my $path = $call == $nr->{execve} ? string_at($p, $addr) : undef;
  return 1 if defined $path && $path eq "$dir/bash" && (readlink("/proc/$p/fd/0") // '') =~ m{^/dev/pts/\d+$};
  note_skipped($path);
  return defined $path && $path eq "$dir/sh";
}

my $status;
until (defined $status) {
  if ($ended) {
    $ended = 0;
    $status = $? if waitpid($pid, POSIX::WNOHANG()) == $pid;
    last if defined $status;
  }
  my $ready = '';
  vec($ready, $listener, 1) = 1;
  # The one-second limit covers a child that ended just before select began.
  if (select($ready, undef, undef, 1) <= 0) { $ended = 1; next }
  my $ask = "\0" x 80;    # struct seccomp_notif: u64 id, u32 pid, u32 flags, then s32 nr, u32 arch, u64 ip, u64 args[6]
  next if syscall($nr->{ioctl}, $listener, 0xc0502100, $ask) < 0;    # SECCOMP_IOCTL_NOTIF_RECV; the asker may have gone
  my ($id, $p, undef, $call, undef, undef, $addr) = unpack 'QLLlLQQ', $ask;
  # struct seccomp_notif_resp: u64 id, s64 val, s32 error, u32 flags (1 = let the call go on). -13 is EACCES.
  my $answer = allowed($p, $call, $addr) ? pack('QqlL', $id, 0, 0, 1) : pack('QqlL', $id, 0, -13, 0);
  syscall($nr->{ioctl}, $listener, 0xc0182101, $answer);    # SECCOMP_IOCTL_NOTIF_SEND
}
if (my $s = $status & 127) {
  $SIG{$_} = 'DEFAULT' for qw(TERM INT HUP);
  kill $s, $$;
}
exit($status >> 8);
