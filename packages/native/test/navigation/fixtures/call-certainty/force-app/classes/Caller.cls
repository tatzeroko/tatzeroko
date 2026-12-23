public class Caller {
	public static void /*@Caller.run*/run(Greeter greeter, English english) {
		String a = greeter./*@site.interface*/greet();
		String b = Shout./*@site.static*/loud(a);
		String c = english./*@site.concrete*/greet();
		Missing missing;
		missing./*@site.unresolved*/go();
	}
}
