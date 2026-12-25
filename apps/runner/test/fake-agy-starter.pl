# BOS-4549: starts programs the way Google's agy does, for agy-command-fence.test.ts. A copy of perl runs it, so the start gate
# sees a program file of its own as "agy". Each argument is one start: "pty" or "none", then the program and its arguments,
# joined by \x1f. "pty" gives the program a terminal as its input, as agy gives a command; "none" gives it /dev/null.
# Prints "=== <n>" and then what the program printed, or "refused: <reason>".
use strict;
use warnings;
use POSIX ();
$| = 1;
my $n = 0;
for my $start (@ARGV) {
  my ($input, @cmd) = split /\x1f/, $start;
  my $stdin = '/dev/null';
  my $terminal;
  if ($input eq 'pty') {
    open($terminal, '+<', '/dev/ptmx') or die "no terminal: $!";
    my $arg = pack 'i', 0;
    ioctl($terminal, 0x40045431, $arg) or die "unlock: $!";    # TIOCSPTLCK
    ioctl($terminal, 0x80045430, $arg) or die "number: $!";    # TIOCGPTN
    $stdin = '/dev/pts/' . unpack 'i', $arg;
  }
  pipe(my $read, my $write) or die "pipe: $!";
  my $pid = fork();
  die "fork: $!" unless defined $pid;
  if (!$pid) {
    POSIX::setsid();
    open(STDIN, '<', $stdin) or die "input $stdin: $!";
    open(STDOUT, '>&', $write) or die "output: $!";
    open(STDERR, '>&', $write) or die "output: $!";
    { no warnings 'exec'; exec { $cmd[0] } @cmd }
    print STDOUT "refused: $!\n";
    POSIX::_exit(126);
  }
  close $write;
  my $out = join '', <$read>;
  waitpid $pid, 0;
  print "=== ", $n++, "\n$out";
}
