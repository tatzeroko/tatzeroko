trigger /*@AccountTrigger*/AccountTrigger on Account (before insert) {
	Outer.Mode mode = Outer.Mode./*@site.on*/ON;
}
