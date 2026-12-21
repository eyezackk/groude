Output docs/media/quickstart.gif
Set Shell bash
Set FontSize 15
Set Width 1180
Set Height 720
Set Padding 18
Set Theme "Catppuccin Mocha"
Set TypingSpeed 35ms
Source docs/tapes/_setup.tape

Type "groude init --mock --yes --port 9797 --mock-port 9798" Sleep 300ms Enter
Sleep 1.8s
Type "groude up" Sleep 300ms Enter
Sleep 2.5s
Type "clear" Enter Sleep 400ms
Type "groude doctor --e2e" Sleep 300ms Enter
Sleep 5s
Type "clear" Enter Sleep 400ms
Type "groude list" Sleep 300ms Enter
Sleep 4s
Type `groude ask "AI & Agents Scout" "anything worth trying today?"` Sleep 300ms Enter
Sleep 4.5s
Type "clear" Enter Sleep 400ms
Type "groude status" Sleep 300ms Enter
Sleep 2.5s
Type "groude down" Sleep 300ms Enter
Sleep 2s
