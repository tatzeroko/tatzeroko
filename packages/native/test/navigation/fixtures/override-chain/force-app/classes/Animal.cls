public abstract class /*@Animal*/Animal {
	public abstract String /*@Animal.sound*/sound();
	public virtual String /*@Animal.describe*/describe() {
		return /*@site.selfSound*/sound();
	}
}
