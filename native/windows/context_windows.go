package main

import (
	"fmt"
	"time"
)

const contextUIATimeout = 600 * time.Millisecond

// 在单独的 goroutine 里取焦点应用和光标周围文字，取完回一条 context。不挡键盘钩子
func handleContext(id, maxBefore, maxAfter int) {
	go func() {
		selectionTurn <- struct{}{}
		defer func() { <-selectionTurn }()
		started := time.Now()
		ctx, className := readContext(maxBefore, maxAfter)
		e := contextEvent(id, ctx, className)
		e["ms"] = time.Since(started).Milliseconds()
		emit(e)
	}()
}

func readContext(maxBefore, maxAfter int) (focusContext, string) {
	hwnd, pid, app, title, className, elevated := foregroundWindowInfo()
	base := focusContext{
		App:    app,
		Title:  title,
		Window: uint64(hwnd),
	}
	if isOwnProcess(pid) {
		base.Reason = "self"
		return base, className
	}
	if elevated {
		base.Reason = "elevated"
		return base, className
	}
	if terminalClasses[className] {
		base.Reason = "terminal"
		return base, className
	}
	ctx, err := uiaReadContext(contextUIATimeout, maxBefore, maxAfter)
	if err == errUIATimeout {
		emit(event{"event": "error", "message": fmt.Sprintf("取上下文时 UI Automation %d 毫秒没回，前台应用可能卡住了", contextUIATimeout.Milliseconds())})
		base.Reason = "failed"
		return base, className
	}
	if err != nil {
		emit(event{"event": "error", "message": "取上下文时 UI Automation 出错：" + err.Error()})
		base.Reason = "failed"
		return base, className
	}
	ctx.App = base.App
	ctx.Title = base.Title
	ctx.Window = base.Window
	return ctx, className
}
