public class Areas {
	public static Decimal /*@Areas.total*/total(/*@use.Shape*/Shape shape, Circle circle) {
		return shape./*@site.area*/area() + circle./*@site.circleArea*/area();
	}
}
