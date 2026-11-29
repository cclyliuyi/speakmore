package main

import (
	"strings"
	"testing"
)

func TestParseContextDefaultsAndClamping(t *testing.T) {
	cmd, err := parseCommand([]byte(`{"cmd":"context","id":7}`))
	if err != nil {
		t.Fatal(err)
	}
	id, before, after, err := parseContext(cmd)
	if err != nil || id != 7 || before != defaultBeforeUnits || after != defaultAfterUnits {
		t.Fatalf("默认参数：%d %d %d %v", id, before, after, err)
	}

	cmd, err = parseCommand([]byte(`{"cmd":"context","id":8,"before":999999,"after":120}`))
	if err != nil {
		t.Fatal(err)
	}
	id, before, after, err = parseContext(cmd)
	if err != nil || id != 8 || before != maxSelectionUnits || after != 120 {
		t.Fatalf("截断上限：%d %d %d %v", id, before, after, err)
	}

	for _, raw := range []string{`{"cmd":"context"}`, `{"cmd":"context","id":1,"before":-1}`, `{"cmd":"context","id":1,"after":-5}`} {
		cmd, err := parseCommand([]byte(raw))
		if err != nil {
			t.Fatal(err)
		}
		if _, _, _, err := parseContext(cmd); err == nil {
			t.Fatalf("%s 没被拒绝", raw)
		}
	}
}

func TestClipTailUTF16PreservesSurrogatePairs(t *testing.T) {
	if got := clipTailUTF16("abcdef", 3); got != "def" {
		t.Fatalf("普通 ASCII：%q", got)
	}
	// 😀 占 2 个 UTF-16 单元
	if got := clipTailUTF16("a😀b", 2); got != "b" {
		t.Fatalf("边界不能劈开代理对：%q", got)
	}
	if got := clipTailUTF16("a😀b", 3); got != "😀b" {
		t.Fatalf("够放整个代理对：%q", got)
	}
	if got := clipTailUTF16("张伟和司马懿", 4); got != "和司马懿" {
		t.Fatalf("中文：%q", got)
	}
}

func TestContextEventBlocksTerminalsAndClipsTitle(t *testing.T) {
	longTitle := strings.Repeat("字", maxTitleUnits+20)
	ev := contextEvent(5, focusContext{
		App:      "WindowsTerminal",
		Title:    longTitle,
		Window:   42,
		Before:   "secret token",
		Selected: "secret",
		After:    "rest",
		Editable: true,
		Via:      "uia",
	}, "CASCADIA_HOSTING_WINDOW_CLASS")
	if ev["reason"] != "terminal" || ev["before"] != "" || ev["selected"] != "" || ev["after"] != "" || ev["editable"] != false {
		t.Fatalf("终端没拦住：%+v", ev)
	}
	if len([]rune(ev["title"].(string))) != maxTitleUnits {
		t.Fatalf("标题没截到上限：%d", len([]rune(ev["title"].(string))))
	}

	ok := contextEvent(6, focusContext{
		App:      "Code",
		Title:    "main.go",
		Window:   99,
		Before:   "hello ",
		Selected: "world",
		After:    "!",
		Editable: true,
		Via:      "uia",
	}, "Chrome_WidgetWin_1")
	if ok["before"] != "hello " || ok["selected"] != "world" || ok["after"] != "!" || ok["editable"] != true {
		t.Fatalf("普通应用上下文不对：%+v", ok)
	}
	if _, hasReason := ok["reason"]; hasReason {
		t.Fatalf("正常回执不应带 reason：%+v", ok)
	}
}
