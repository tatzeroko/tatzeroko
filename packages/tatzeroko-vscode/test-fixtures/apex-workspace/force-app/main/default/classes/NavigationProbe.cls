// Positions where the salesforce-coverage suite records which document
// symbols, workspace symbols, implementations, type hierarchy and call
// hierarchy Salesforce's Apex server offers.
public with sharing class NavigationProbe {
	public interface Shape {
		Integer area();
	}
	public virtual class Base {
		public virtual Integer sides() {
			return 0;
		}
	}
	public class Square extends Base implements Shape {
		public Integer area() {
			return 4;
		}
		public override Integer sides() {
			return 4;
		}
	}
	public static Integer measure(Shape shape) {
		return helper(shape.area());
	}
	private static Integer helper(Integer value) {
		return value + 1;
	}
	public static Integer start() {
		return measure(new Square());
	}
}
