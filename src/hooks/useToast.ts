import * as React from "react"

import type {
  ToastActionElement,
  ToastProps,
} from "@/components/ui/toast"

const TOAST_LIMIT = 1
const TOAST_REMOVE_DELAY = 1000000

type ToasterToast = ToastProps & {
  id: string
  title?: React.ReactNode
  description?: React.ReactNode
  action?: ToastActionElement
}

let count = 0

function genId() {
  count = (count + 1) % Number.MAX_SAFE_INTEGER
  return count.toString()
}

type Action =
  | {
      type: "ADD_TOAST";
      toast: ToasterToast
    }
  | {
      type: "UPDATE_TOAST";
      toast: Partial<ToasterToast>
    }
  | {
      type: "DISMISS_TOAST";
      toastId?: ToasterToast["id"]
    }
  | {
      type: "REMOVE_TOAST";
      toastId?: ToasterToast["id"]
    }

interface State {
  toasts: ToasterToast[]
}

const toastTimeouts = new Map<string, ReturnType<typeof setTimeout>>()

const addToRemoveQueue = (toastId: string) => {
  if (toastTimeouts.has(toastId)) {
    return
  }

  const timeout = setTimeout(() => {
    toastTimeouts.delete(toastId)
    dispatch({
      type: "REMOVE_TOAST",
      toastId: toastId,
    })
  }, TOAST_REMOVE_DELAY)

  toastTimeouts.set(toastId, timeout)
}

export const reducer = (state: State, action: Action): State => {
  switch (action.type) {
    case "ADD_TOAST":
      return {
        ...state,
        toasts: [action.toast, ...state.toasts].slice(0, TOAST_LIMIT),
      }

    case "UPDATE_TOAST":
      return {
        ...state,
        toasts: state.toasts.map((t) =>
          t.id === action.toast.id ? { ...t, ...action.toast } : t
        ),
      }

    case "DISMISS_TOAST": {
      const { toastId } = action

      // ! Side effects ! - This could be extracted into a dismissToast() action,
      // but I'll keep it here for simplicity
      if (toastId) {
        addToRemoveQueue(toastId)
      } else {
        state.toasts.forEach((toast) => {
          addToRemoveQueue(toast.id)
        })
      }

      return {
        ...state,
        toasts: state.toasts.map((t) =>
          t.id === toastId || toastId === undefined
            ? {
                ...t,
                open: false,
              }
            : t
        ),
      }
    }
    case "REMOVE_TOAST":
      if (action.toastId === undefined) {
        return {
          ...state,
          toasts: [],
        }
      }
      return {
        ...state,
        toasts: state.toasts.filter((t) => t.id !== action.toastId),
      }
  }
}

const listeners: Array<(state: State) => void> = []

let memoryState: State = { toasts: [] }

function dispatch(action: Action) {
  memoryState = reducer(memoryState, action)
  // A copy: a listener may remove itself while it runs (whenNoToastOpen), and
  // removing from the array being walked would skip the one after it.
  for (const listener of [...listeners]) listener(memoryState)
}

type Toast = Omit<ToasterToast, "id">

function toast({ ...props }: Toast) {
  const id = genId()

  const update = (props: ToasterToast) =>
    dispatch({
      type: "UPDATE_TOAST",
      toast: { ...props, id },
    })
  const dismiss = () => dispatch({ type: "DISMISS_TOAST", toastId: id })

  dispatch({
    type: "ADD_TOAST",
    toast: {
      ...props,
      id,
      open: true,
      onOpenChange: (open) => {
        if (!open) dismiss()
      },
    },
  })

  return {
    id: id,
    dismiss,
    update,
  }
}

function useToast() {
  const [state, setState] = React.useState<State>(memoryState)

  React.useEffect(() => {
    listeners.push(setState)
    return () => {
      const index = listeners.indexOf(setState)
      if (index > -1) {
        listeners.splice(index, 1)
      }
    }
  }, [state])

  return {
    ...state,
    toast,
    dismiss: (toastId?: string) => dispatch({ type: "DISMISS_TOAST", toastId }),
  }
}

// The toasts in the store now, for code that runs outside a render, such as an
// audit write that settles after the component that started it has unmounted.
function getToasts() {
  return memoryState.toasts
}

// Changes a toast already in the store, such as another action's open toast.
function updateToast(id: string, props: Partial<ToasterToast>) {
  dispatch({ type: "UPDATE_TOAST", toast: { ...props, id } })
}

// Runs `run` once no toast is open: at once if none is, else when the open one
// closes. One toast shows at a time, so a warning that arrives late (an audit
// write that settles after the action's own toast has gone) waits for whatever
// is on screen now rather than replacing it.
function whenNoToastOpen(run: () => void) {
  const noneOpen = (state: State) => !state.toasts.some((t) => t.open)
  if (noneOpen(memoryState)) {
    run()
    return
  }
  const listener = (state: State) => {
    if (!noneOpen(state)) return
    const index = listeners.indexOf(listener)
    if (index > -1) listeners.splice(index, 1)
    run()
  }
  listeners.push(listener)
}

export { useToast, toast, getToasts, updateToast, whenNoToastOpen }
