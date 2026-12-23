public class Caller {
	public static void /*@Caller.go*/go(Step step) {
		Only./*@site.solo*/solo(1);
		Pair./*@site.two*/two('x');
		step./*@site.step*/run(1);
	}
}
