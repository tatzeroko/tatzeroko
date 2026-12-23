public class Job {
	public static void /*@Job.run*/run() {
		Printer./*@site.text*/print('x');
		Printer./*@site.number*/print(5);
		Printer./*@site.null*/print(null);
	}
}
