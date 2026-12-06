# A session's terminal

The daemon is each session's terminal. Every byte the agent writes goes through a screen model (the mirror), and
the daemon answers what the agent asks the terminal, whether or not a client is watching. Clients that show a
session in a real terminal leave those questions to the daemon (`daemon.info` says whether it answers them; see
`ReplyFilter` in `packages/core/src/terminal/replies.ts`).

## Replies

`vectors/replies.json` is the contract, generated from the TypeScript daemon (its mirror is xterm.js, its colour
answers are `replies.ts`). Each case is the output an agent writes, in the chunks it arrives in, and what the
terminal sends back:

- `reports`: device attributes (DA1, DA2), status (DSR 5), cursor position (CPR and DECXCPR), and setting
  reports (DECRQSS). A report describes the terminal at the point the query is read, not after the rest of the
  chunk. The cursor position is absolute (also in origin mode), and a line filled to its last column reports
  the column after it until the next character wraps.
- `modes`: the state each mode query (DECRQM) reports, before and after the mode is set.
- `colours`: OSC 4, 10 and 11 queries, answered with the user's terminal colours (as clients reported them with
  `colors.set`). Unknown colours get no answer. They are answered before the reports of the same chunk.

Anything not listed gets no answer.

## Snapshots

A client attaching to a session gets one snapshot of the mirror: the visible screen, up to 500 lines of
scrollback, the alternate screen when it is active, and the modes a client needs to send the right input
(cursor keys, keypad, bracketed paste, mouse tracking and its encoding). Written into an empty terminal of the
same size, it shows what the session's terminal shows.
