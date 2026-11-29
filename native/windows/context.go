package main

// 光标周围上下文的纯逻辑（不碰 Windows 接口，任何系统上都能 go test）。
// 给语音输入提供当前应用、窗口标题、光标前后文字和选区，也在粘贴后轮询用来检测用户修改。

const (
	defaultBeforeUnits      = 1500
	defaultAfterUnits       = 500
	maxTitleUnits           = 300
	maxSelectedContextUnits = 2000
)

type focusContext struct {
	App      string
	Title    string
	Window   uint64
	Before   string
	Selected string
	After    string
	Editable bool
	Via      string
	Reason   string
}

func contextEvent(id int, c focusContext, windowClass string) event {
	title := clipUTF16(c.Title, maxTitleUnits)
	e := event{
		"event":    "context",
		"id":       id,
		"app":      c.App,
		"title":    title,
		"window":   c.Window,
		"before":   "",
		"selected": "",
		"after":    "",
		"editable": c.Editable,
		"via":      c.Via,
	}
	if terminalClasses[windowClass] {
		e["editable"] = false
		e["reason"] = "terminal"
		return e
	}
	if c.Reason != "" {
		e["reason"] = c.Reason
		return e
	}
	e["before"] = clipTailUTF16(c.Before, maxSelectionUnits)
	e["selected"] = clipUTF16(c.Selected, maxSelectedContextUnits)
	e["after"] = clipUTF16(c.After, maxSelectionUnits)
	return e
}

// 从末尾截取最多 max 个 UTF-16 单元，按 rune 边界切，不把代理对劈成两半
func clipTailUTF16(text string, max int) string {
	if max <= 0 || text == "" {
		return ""
	}
	runes := []rune(text)
	units := 0
	start := len(runes)
	for i := len(runes) - 1; i >= 0; i-- {
		r := runes[i]
		n := 1
		if r > 0xFFFF {
			n = 2
		}
		if units+n > max {
			break
		}
		units += n
		start = i
	}
	return string(runes[start:])
}
