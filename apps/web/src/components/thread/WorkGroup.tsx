/**
 * an agent's work between two things it said: its tool calls and thinking, folded into one line ("ran 3 commands,
 * edited 2 files") that opens to every step; while it runs, the latest steps show.
 */
import type { ChatItem } from "@arco/core/chat/types"
import {
  Brain,
  ChevronRight,
  FileEdit,
  FileSearch,
  FileText,
  Globe,
  ListTodo,
  Loader2,
  Terminal,
  Wrench,
  X,
} from "lucide-react"
import { useState } from "react"
import { cn } from "../../ui/cn.ts"

type Tool = Extract<ChatItem, { kind: "tool" }>
type Step = Tool | Extract<ChatItem, { kind: "thinking" }>

type Cat = "command" | "edit" | "read" | "search" | "web" | "todo" | "other"

export function categoryOf(name: string): Cat {
  const n = name.toLowerCase()
  if (/bash|shell|exec|command|terminal|run/.test(n)) return "command"
  if (/edit|write|patch|create|replace|notebook/.test(n)) return "edit"
  if (/grep|glob|search|find|list|ls/.test(n)) return "search"
  if (/read|view|open|cat/.test(n)) return "read"
  if (/web|fetch|http|browse/.test(n)) return "web"
  if (/todo|plan|task/.test(n)) return "todo"
  return "other"
}

const ICON: Record<Cat, typeof Terminal> = {
  command: Terminal,
  edit: FileEdit,
  read: FileText,
  search: FileSearch,
  web: Globe,
  todo: ListTodo,
  other: Wrench,
}

function summary(steps: Step[]): string {
  const n: Record<Cat, number> = { command: 0, edit: 0, read: 0, search: 0, web: 0, todo: 0, other: 0 }
  for (const s of steps) if (s.kind === "tool") n[categoryOf(s.name)]++
  const parts: string[] = []
  const say = (k: Cat, one: string, many: string) => {
    if (n[k]) parts.push(n[k] === 1 ? one : many.replace("#", String(n[k])))
  }
  say("command", "ran a command", "ran # commands")
  say("edit", "edited a file", "made # edits")
  say("read", "read a file", "read # files")
  say("search", "searched", "searched # times")
  say("web", "fetched a page", "fetched # pages")
  say("todo", "updated the plan", "updated the plan # times")
  say("other", "used a tool", "used # tools")
  if (!parts.length) return "Thought"
  const s = parts.join(", ")
  return s[0]!.toUpperCase() + s.slice(1)
}

function StepRow({ step }: { step: Step }) {
  const [open, setOpen] = useState(false)
  if (step.kind === "thinking") {
    return (
      <div className="text-[13px]">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="flex w-full items-center gap-2 py-1 text-left text-muted-foreground hover:text-foreground"
        >
          <Brain className="size-3.5 shrink-0" />
          <span className={cn("truncate", step.streaming && "shimmer")}>
            {step.streaming ? "Thinking" : step.text.split("\n")[0]?.slice(0, 120) || "Thought"}
          </span>
        </button>
        {open && <p className="mb-2 ml-5.5 whitespace-pre-wrap text-xs text-muted-foreground">{step.text}</p>}
      </div>
    )
  }
  const Icon = ICON[categoryOf(step.name)]
  return (
    <div className="text-[13px]">
      <button
        type="button"
        disabled={!step.output}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 py-1 text-left text-muted-foreground enabled:hover:text-foreground"
      >
        {step.status === "running" ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin" />
        ) : step.status === "failed" ? (
          <X className="size-3.5 shrink-0 text-destructive" />
        ) : (
          <Icon className="size-3.5 shrink-0" />
        )}
        <span className="shrink-0 font-medium text-foreground/80">{step.name}</span>
        <span className={cn("min-w-0 truncate font-mono text-xs", step.status === "running" && "shimmer")}>
          {step.title}
        </span>
      </button>
      {open && step.output && (
        <pre className="mb-2 ml-5.5 max-h-72 overflow-auto rounded-md border bg-code p-2 font-mono text-[11.5px] leading-relaxed text-muted-foreground">
          {step.output}
        </pre>
      )}
    </div>
  )
}

const LIVE_TAIL = 4

export function WorkGroup({ steps, live }: { steps: Step[]; live: boolean }) {
  const [open, setOpen] = useState(false)
  const running = live && steps.some((s) => (s.kind === "tool" ? s.status === "running" : s.streaming))
  const failed = steps.filter((s) => s.kind === "tool" && s.status === "failed").length
  const shown = open ? steps : running ? steps.slice(-LIVE_TAIL) : []
  return (
    <div className="my-1">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="group flex items-center gap-1.5 py-1 text-[13px] text-muted-foreground hover:text-foreground"
      >
        <ChevronRight className={cn("size-3.5 transition-transform", (open || running) && "rotate-90")} />
        <span className={cn(running && "shimmer")}>{running ? "Working" : summary(steps)}</span>
        {failed > 0 && <span className="text-destructive">· {failed} failed</span>}
        {running && steps.length > LIVE_TAIL && !open && (
          <span className="text-xs">· {steps.length - LIVE_TAIL} earlier</span>
        )}
      </button>
      {shown.length > 0 && (
        <div className="ml-1.5 border-l pl-3">
          {shown.map((s) => (
            <StepRow key={s.id} step={s} />
          ))}
        </div>
      )}
    </div>
  )
}
