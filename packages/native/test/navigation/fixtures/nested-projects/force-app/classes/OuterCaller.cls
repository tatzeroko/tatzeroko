public class OuterCaller {
	public static void run() {
		Helper./*@outer.site*/help();
	}
}
