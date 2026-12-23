public class Kennel {
	public static String /*@Kennel.hear*/hear(Animal animal, Puppy puppy) {
		return animal./*@site.animalSound*/sound() + puppy./*@site.puppySound*/sound();
	}
}
