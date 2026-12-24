@IsTest
public class /*@Outer*/Outer {
	private Integer /*@Outer.first*/first, /*@Outer.second*/second;
	public String /*@Outer.label*/label { get; set; }
	public /*@Outer.ctor*/Outer() {
	}
	@IsTest
	static void /*@Outer.check*/check(Integer count, List<String> names) {
		/*@use.Inner*/Inner inner = new Inner();
	}
	public class /*@Outer.Inner*/Inner {
		public void /*@Outer.Inner.ping*/ping() {
		}
	}
	public interface /*@Outer.Port*/Port {
		void /*@Outer.Port.open*/open();
	}
	public enum /*@Outer.Mode*/Mode { /*@Outer.Mode.ON*/ON, /*@Outer.Mode.OFF*/OFF }
}
